import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createPrismaClient, type PrismaClient } from '../../packages/database/src/index.js';
import { validateTestDatabaseUrl } from '../../packages/database/src/test-database-url.js';
import { loadEvaluationDataset } from './runner.js';

const stageTimeoutMs = 10_000;
const overallTimeoutMs = 45_000;
const requiredTools = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];
const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

type DiagnosticConfig = {
  databaseUrl: string;
  token: string;
  userId: string;
  commerceUrl: URL;
  mcpUrl: URL;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function localUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is invalid.`);
  }
  if (!localHosts.has(url.hostname.toLowerCase())) {
    throw new Error(`${name} must target a local service.`);
  }
  return url;
}

function readEnvironment(): DiagnosticConfig {
  const required = [
    'TEST_DATABASE_URL',
    'GENIE_EVAL_USER_ID',
    'GENIE_EVAL_SESSION_TOKEN',
    'GENIE_EVAL_ALLOW_TEST_MUTATIONS',
  ] as const;
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`[diagnose] Missing required variable names: ${missing.join(', ')}`);
    throw new Error(`Required evaluation variables are missing: ${missing.join(', ')}.`);
  }

  const token = process.env['GENIE_EVAL_SESSION_TOKEN']!;
  const userId = process.env['GENIE_EVAL_USER_ID']!;
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(token) || !userId.trim() || userId.length > 100) {
    throw new Error('Evaluation session configuration is invalid.');
  }
  if (process.env['GENIE_EVAL_ALLOW_TEST_MUTATIONS'] !== 'YES') {
    throw new Error('GENIE_EVAL_ALLOW_TEST_MUTATIONS must be YES for evaluation readiness.');
  }

  const commerceUrl = localUrl(
    process.env['GENIE_EVAL_COMMERCE_URL'] ?? 'http://localhost:4000',
    'GENIE_EVAL_COMMERCE_URL',
  );
  const mcpUrl = localUrl(
    process.env['GENIE_EVAL_MCP_URL'] ?? 'http://localhost:4100/mcp',
    'GENIE_EVAL_MCP_URL',
  );
  const webUrl = process.env['GENIE_EVAL_WEB_URL'];
  if (webUrl) localUrl(webUrl, 'GENIE_EVAL_WEB_URL');

  const configuredMcpUrl = process.env['MCP_SERVER_URL'];
  if (configuredMcpUrl && localUrl(configuredMcpUrl, 'MCP_SERVER_URL').href !== mcpUrl.href) {
    throw new Error('MCP_SERVER_URL does not match GENIE_EVAL_MCP_URL.');
  }

  return {
    databaseUrl: process.env['TEST_DATABASE_URL']!,
    token,
    userId,
    commerceUrl,
    mcpUrl,
  };
}

async function runStage<T>(
  name: string,
  action: () => Promise<T> | T,
  setActiveStage: (name: string) => void,
): Promise<T> {
  setActiveStage(name);
  const startedAt = Date.now();
  console.log(`[diagnose] START ${name}`);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(action),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('stage timeout')), stageTimeoutMs);
      }),
    ]);
    console.log(`[diagnose] PASS ${name} (${Date.now() - startedAt} ms)`);
    return result;
  } catch (error) {
    const suffix =
      error instanceof Error && error.message === 'stage timeout' ? ' (10-second timeout)' : '';
    console.error(`[diagnose] FAIL ${name}${suffix}`);
    throw new Error(`Diagnostic stage failed: ${name}.`);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function main() {
  let activeStage = 'environment';
  let config: DiagnosticConfig | undefined;
  let prisma: PrismaClient | undefined;
  let client: Client | undefined;
  let transport: StreamableHTTPClientTransport | undefined;
  let failed = false;
  let failedStage: string | undefined;

  const overallTimeout = setTimeout(() => {
    console.error(`[diagnose] FAIL ${activeStage} (45-second overall timeout)`);
    process.exit(2);
  }, overallTimeoutMs);

  try {
    config = await runStage('environment', readEnvironment, (name) => {
      activeStage = name;
    });

    await runStage(
      'database target',
      () => {
        const validated = validateTestDatabaseUrl(config!.databaseUrl);
        const target = new URL(validated);
        if (
          target.hostname !== 'localhost' ||
          target.port !== '5432' ||
          decodeURIComponent(target.pathname.slice(1)) !== 'twiggy_genie_test'
        ) {
          throw new Error('Unexpected database target.');
        }
      },
      (name) => {
        activeStage = name;
      },
    );

    await runStage(
      'evaluation dataset',
      async () => {
        const dataset = await loadEvaluationDataset();
        if (dataset.cases.length < 25) throw new Error('Insufficient valid cases.');
        console.log(
          `[diagnose] Dataset records: ${dataset.totalCases}; valid: ${dataset.cases.length}; skipped: ${dataset.skippedCases.length}`,
        );
      },
      (name) => {
        activeStage = name;
      },
    );

    await runStage(
      'database session verification',
      async () => {
        prisma = createPrismaClient(config!.databaseUrl);
        await prisma.$connect();
        const tokenHash = createHash('sha256').update(config!.token).digest('hex');
        const session = await prisma.authSession.findUnique({
          where: { tokenHash },
          select: { userId: true, expiresAt: true, revokedAt: true },
        });
        if (
          !session ||
          session.userId !== config!.userId ||
          session.revokedAt ||
          session.expiresAt <= new Date()
        ) {
          throw new Error('Session is invalid.');
        }
      },
      (name) => {
        activeStage = name;
      },
    );

    await runStage(
      'Commerce API GET /api/auth/me',
      async () => {
        const response = await fetch(new URL('/api/auth/me', config!.commerceUrl), {
          headers: { authorization: `Bearer ${config!.token}` },
          cache: 'no-store',
          signal: AbortSignal.timeout(stageTimeoutMs),
        });
        if (!response.ok) throw new Error('Commerce API authentication failed.');
        const body: unknown = await response.json();
        if (
          !isRecord(body) ||
          !isRecord(body['user']) ||
          body['user']['id'] !== config!.userId ||
          !isRecord(body['user']['profile'])
        ) {
          throw new Error('Evaluation account or profile is unavailable.');
        }
      },
      (name) => {
        activeStage = name;
      },
    );

    await runStage(
      'MCP tools/list',
      async () => {
        client = new Client({ name: 'twiggy-genie-evaluation-diagnostic', version: '1.0.0' });
        transport = new StreamableHTTPClientTransport(config!.mcpUrl, {
          requestInit: {
            headers: { authorization: `Bearer ${config!.token}` },
            signal: AbortSignal.timeout(stageTimeoutMs),
          },
        });
        await client.connect(transport);
        const listed = await client.listTools();
        const names = new Set(listed.tools.map((tool) => tool.name));
        if (requiredTools.some((name) => !names.has(name))) {
          throw new Error('One or more required MCP tools are unavailable.');
        }
        console.log(`[diagnose] Required MCP tools present: ${requiredTools.length}`);
      },
      (name) => {
        activeStage = name;
      },
    );
  } catch (error) {
    failed = true;
    failedStage =
      error instanceof Error && error.message.startsWith('Diagnostic stage failed: ')
        ? error.message.slice('Diagnostic stage failed: '.length, -1)
        : activeStage;
  } finally {
    try {
      await runStage(
        'read-only resource cleanup',
        async () => {
          await client?.close();
          await transport?.close();
          await prisma?.$disconnect();
        },
        (name) => {
          activeStage = name;
        },
      );
    } catch {
      failed = true;
      failedStage ??= activeStage;
    }
    clearTimeout(overallTimeout);
  }

  if (failed) {
    console.error(`[diagnose] Preflight did not pass at ${failedStage ?? activeStage}.`);
    process.exitCode = 1;
  } else {
    console.log(
      '[diagnose] READ-ONLY PREFLIGHT PASSED. No profile, cart, or order operation was called.',
    );
  }
}

void main().catch(() => {
  console.error('[diagnose] Diagnostic failed without exposing underlying error details.');
  process.exitCode = 1;
});
