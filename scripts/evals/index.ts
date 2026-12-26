import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createPrismaClient } from '../../packages/database/src/index.js';
import { validateTestDatabaseUrl } from '../../packages/database/src/test-database-url.js';
import { withEvaluationAccount } from './account.js';
import {
  loadEvaluationDataset,
  runEvaluationCases,
  writeEvaluationProgress,
  type EvaluationEvent,
  type EvaluationDataset,
  type EvaluationIntent,
  type EvaluationObservation,
  type EvaluationReport,
} from './runner.js';
import { withEvaluationTimeout } from './timeouts.js';

const httpRequestTimeoutMs = 10_000;
const mcpOperationTimeoutMs = 10_000;
const chatRequestTimeoutMs = 180_000;
const reportDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../reports/evals');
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

type SavedProfile = {
  city: string | null;
  diet: EvaluationIntent['profile']['diet'] | null;
  allergens: string[];
  defaultBudgetCents: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function startupStage<T>(stage: string, action: () => Promise<T>): Promise<T> {
  process.stderr.write(`[evals] ${stage}: started\n`);
  try {
    const result = await action();
    process.stderr.write(`[evals] ${stage}: completed\n`);
    return result;
  } catch (error) {
    process.stderr.write(
      `[evals] ${stage}: failed (${error instanceof Error ? error.name : 'UnknownError'})\n`,
    );
    throw error;
  }
}

function localUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid localhost URL.`);
  }
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname.toLowerCase())) {
    throw new Error(`${name} must target a local service.`);
  }
  return url;
}

export function validateEvaluationDatabaseTarget(configuredUrl: string | undefined) {
  if (!configuredUrl) {
    throw new Error('Set TEST_DATABASE_URL explicitly to localhost:5432/twiggy_genie_test.');
  }
  const databaseUrl = validateTestDatabaseUrl(configuredUrl);
  const parsed = new URL(databaseUrl);
  if (
    parsed.hostname !== 'localhost' ||
    parsed.port !== '5432' ||
    decodeURIComponent(parsed.pathname.slice(1)) !== 'twiggy_genie_test'
  ) {
    throw new Error('Evaluation requires localhost:5432/twiggy_genie_test.');
  }
  return databaseUrl;
}

async function requestJson(
  url: URL,
  token: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
  timeoutMs = httpRequestTimeoutMs,
): Promise<Record<string, unknown>> {
  return withEvaluationTimeout('Commerce API request', timeoutMs, async (signal) => {
    const requestSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    const response = await fetcher(url, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      cache: 'no-store',
      signal: requestSignal,
    });
    if (!response.ok)
      throw new Error(`Authenticated test request returned HTTP ${response.status}.`);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body))
      throw new Error('Authenticated test request returned an invalid JSON response.');
    return body;
  });
}

async function clearTestCart(
  commerceUrl: URL,
  token: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = httpRequestTimeoutMs,
) {
  const result = await requestJson(
    new URL('/api/cart', commerceUrl),
    token,
    { method: 'DELETE' },
    fetcher,
    timeoutMs,
  );
  const cart = result['cart'];
  if (!isRecord(cart) || !Array.isArray(cart['items']) || cart['items'].length !== 0) {
    throw new Error('Evaluation cart cleanup was not confirmed by the commerce API.');
  }
}

function profileMatches(actual: unknown, expected: SavedProfile) {
  if (!isRecord(actual)) return false;
  return (
    actual['city'] === expected.city &&
    actual['diet'] === expected.diet &&
    actual['defaultBudgetCents'] === expected.defaultBudgetCents &&
    Array.isArray(actual['allergens']) &&
    JSON.stringify(actual['allergens']) === JSON.stringify(expected.allergens)
  );
}

async function updateTestProfile(
  commerceUrl: URL,
  token: string,
  profile: SavedProfile,
  fetcher: typeof fetch = fetch,
  timeoutMs = httpRequestTimeoutMs,
) {
  const response = await requestJson(
    new URL('/api/profile', commerceUrl),
    token,
    {
      method: 'PUT',
      body: JSON.stringify({
        city: profile.city,
        diet: profile.diet,
        allergens: profile.allergens,
        defaultBudgetCents: profile.defaultBudgetCents,
      }),
    },
    fetcher,
    timeoutMs,
  );
  const user = response['user'];
  if (!isRecord(user) || !profileMatches(user['profile'], profile)) {
    throw new Error('The commerce API did not confirm the evaluation profile update.');
  }
}

async function setTestProfile(
  commerceUrl: URL,
  token: string,
  intent: EvaluationIntent,
  fetcher: typeof fetch = fetch,
  timeoutMs = httpRequestTimeoutMs,
) {
  await updateTestProfile(
    commerceUrl,
    token,
    {
      city: intent.profile.city,
      diet: intent.profile.diet,
      allergens: intent.profile.allergens,
      defaultBudgetCents:
        intent.profile.budget === undefined ? null : Math.round(intent.profile.budget * 100),
    },
    fetcher,
    timeoutMs,
  );
}

export async function executeChatCase(
  webUrl: URL,
  commerceUrl: URL,
  token: string,
  intent: EvaluationIntent,
  fetcher: typeof fetch = fetch,
  timeouts: { httpRequestMs?: number; chatRequestMs?: number } = {},
): Promise<EvaluationObservation> {
  const httpTimeoutMs = timeouts.httpRequestMs ?? httpRequestTimeoutMs;
  const chatTimeoutMs = timeouts.chatRequestMs ?? chatRequestTimeoutMs;
  try {
    await setTestProfile(commerceUrl, token, intent, fetcher, httpTimeoutMs);
    await clearTestCart(commerceUrl, token, fetcher, httpTimeoutMs);
    const startedAt = performance.now();
    return await withEvaluationTimeout('Genie chat request', chatTimeoutMs, async (signal) => {
      const response = await fetcher(new URL('/api/genie/chat', webUrl), {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: intent.text }),
        cache: 'no-store',
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`Genie chat returned HTTP ${response.status}.`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let assistantText = '';
      const events: EvaluationEvent[] = [];
      const consume = (line: string) => {
        if (!line.trim()) return;
        const event: unknown = JSON.parse(line);
        if (typeof event !== 'object' || event === null || Array.isArray(event)) return;
        const record = event as EvaluationEvent;
        events.push(record);
        if (record['type'] === 'text' && typeof record['text'] === 'string') {
          assistantText += record['text'];
        }
      };
      while (true) {
        const chunk = await reader.read();
        buffer += decoder.decode(chunk.value, { stream: !chunk.done });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) consume(line);
        if (chunk.done) break;
      }
      consume(buffer);
      return { assistantText, events, latencyMs: performance.now() - startedAt };
    });
  } finally {
    await clearTestCart(commerceUrl, token, fetcher, httpTimeoutMs);
  }
}

async function verifyMcpSession(mcpUrl: URL, token: string) {
  const client = new Client({ name: 'twiggy-genie-evaluation-runner', version: '1.0.0' });
  const timeoutFetch = (input: string | URL, init?: RequestInit): Promise<Response> =>
    withEvaluationTimeout('MCP HTTP request', mcpOperationTimeoutMs, (signal) => {
      const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
      return fetch(input, { ...init, signal: requestSignal });
    });
  const transport = new StreamableHTTPClientTransport(mcpUrl, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: timeoutFetch,
  });
  try {
    await startupStage('MCP connection', () =>
      withEvaluationTimeout('MCP connection', mcpOperationTimeoutMs, async () => {
        await client.connect(transport);
      }),
    );
    const listed = await startupStage('MCP tool discovery', () =>
      withEvaluationTimeout('MCP tool discovery', mcpOperationTimeoutMs, () => client.listTools()),
    );
    const names = new Set(listed.tools.map((tool) => tool.name));
    if (requiredTools.some((name) => !names.has(name))) {
      throw new Error('Authenticated MCP server is missing one or more required tools.');
    }
  } finally {
    await startupStage('MCP client cleanup', () =>
      withEvaluationTimeout('MCP client cleanup', mcpOperationTimeoutMs, async () => {
        await client.close();
      }),
    ).catch(() => undefined);
    await startupStage('MCP transport cleanup', () =>
      withEvaluationTimeout('MCP transport cleanup', mcpOperationTimeoutMs, async () => {
        await transport.close();
      }),
    ).catch(() => undefined);
  }
}

function savedProfileFromAuthResponse(value: unknown): SavedProfile {
  if (!isRecord(value) || !isRecord(value['user']) || !isRecord(value['user']['profile'])) {
    throw new Error('The dedicated evaluation account must have an existing profile to restore.');
  }
  const profile = value['user']['profile'];
  if (
    (profile['city'] !== null && typeof profile['city'] !== 'string') ||
    (profile['diet'] !== null &&
      !['veg', 'nonveg', 'jain', 'eggetarian'].includes(String(profile['diet']))) ||
    !Array.isArray(profile['allergens']) ||
    !profile['allergens'].every((allergen) => typeof allergen === 'string') ||
    (profile['defaultBudgetCents'] !== null &&
      (typeof profile['defaultBudgetCents'] !== 'number' ||
        !Number.isSafeInteger(profile['defaultBudgetCents'])))
  ) {
    throw new Error('The dedicated evaluation account profile cannot be safely restored.');
  }
  return {
    city: profile['city'] as string | null,
    diet: profile['diet'] as SavedProfile['diet'],
    allergens: profile['allergens'] as string[],
    defaultBudgetCents: profile['defaultBudgetCents'] as number | null,
  };
}

function addDatasetReportMetadata(
  report: EvaluationReport,
  dataset: EvaluationDataset,
): EvaluationReport {
  return {
    ...report,
    executionTimestamp: new Date().toISOString(),
    datasetVersion: dataset.datasetVersion,
    uniqueRequestTemplateCount: dataset.uniqueRequestTemplateCount,
    duplicateRequestTemplateCount: dataset.duplicateRequestTemplateCount,
    repeatedRequestCaseCount: dataset.repeatedRequestCaseCount,
    duplicateRequestTemplates: dataset.duplicateRequestTemplates,
    knownLimitations: [
      ...report.knownLimitations,
      `The ${dataset.totalCases} supplied rows contain ${dataset.uniqueRequestTemplateCount} unique request templates; ${dataset.duplicateRequestTemplateCount} templates are repeated.`,
    ],
  };
}

function safeModelLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const label = value.trim();
  if (
    !/^[a-z0-9][a-z0-9._/-]{0,99}$/i.test(label) ||
    /(?:gsk_|sk-|bearer|secret|password|token)/i.test(label)
  ) {
    return undefined;
  }
  return label;
}

function safeReportErrorMessage(value: string): string {
  const safeMessages = [
    /^Authenticated test request returned HTTP \d{3}\.$/,
    /^Genie chat returned HTTP \d{3}\.$/,
    /^Execution failed \([A-Za-z][A-Za-z0-9]*\)\.$/,
    /^(?:Commerce API request|Genie chat request|Dataset load|MCP HTTP request|MCP connection|MCP tool discovery|Test database connection|Evaluation session verification|Test database cleanup|MCP client cleanup|MCP transport cleanup|MCP order placement|MCP tool [a-z_]+) timed out after \d+ ms\.$/,
    /^The Genie stream reported an error\.$/,
    /^Genie could not complete the model request\. Please try again shortly\.$/,
    /^Twiggy could not reach the commerce service\. Please try again\.$/,
    /^Evaluation cart cleanup was not confirmed by the commerce API\.$/,
    /^The commerce API did not confirm the evaluation profile update\.$/,
    /^Original profile restoration was not confirmed by the commerce API\.$/,
    /^Duplicate intent ID \d+\.$/,
    /^Intent record \d+ (?:must contain id, profile, text, and expect\.|contains unsupported fields\.|has an invalid id, profile, or text\.|has unsupported or invalid expected outcomes\.)$/,
    /^Invalid intent record\.$/,
  ];
  return safeMessages.some((pattern) => pattern.test(value))
    ? value
    : 'Error details redacted to protect credentials and personal data.';
}

function sanitizeEvaluationReport(report: EvaluationReport): EvaluationReport {
  const sanitizeResult = (result: EvaluationReport['results'][number]) => ({
    ...result,
    ...(result.errorMessage === undefined
      ? {}
      : { errorMessage: safeReportErrorMessage(result.errorMessage) }),
    ...(result.modelProvider === undefined
      ? {}
      : safeModelLabel(result.modelProvider)
        ? { modelProvider: safeModelLabel(result.modelProvider) }
        : { modelProvider: undefined }),
    ...(result.model === undefined
      ? {}
      : safeModelLabel(result.model)
        ? { model: safeModelLabel(result.model) }
        : { model: undefined }),
  });
  const timestamp = report.executionTimestamp ?? new Date().toISOString();

  return {
    ...report,
    executionTimestamp: timestamp,
    modelProvider: safeModelLabel(report.modelProvider) ?? null,
    model: safeModelLabel(report.model) ?? null,
    modelProvidersUsed: report.modelProvidersUsed
      .map(safeModelLabel)
      .filter((value): value is string => value !== undefined),
    modelsUsed: report.modelsUsed
      .map(safeModelLabel)
      .filter((value): value is string => value !== undefined),
    skippedCaseDetails: report.skippedCaseDetails.map((item) => ({
      ...item,
      reason: safeReportErrorMessage(item.reason),
    })),
    results: report.results.map(sanitizeResult),
    ...(report.duplicateRequestTemplates
      ? {
          duplicateRequestTemplates: report.duplicateRequestTemplates.map((item) => ({
            ...item,
            template: '[redacted]',
          })),
        }
      : {}),
  };
}

export async function persistEvaluationReport(
  report: EvaluationReport,
  directory = reportDirectory,
): Promise<string> {
  const safeReport = sanitizeEvaluationReport(report);
  const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  const safeTimestamp = timestampPattern.test(safeReport.executionTimestamp!)
    ? safeReport.executionTimestamp!
    : new Date().toISOString();
  safeReport.executionTimestamp = safeTimestamp;
  const timestamp = safeTimestamp.replace(/[:.]/g, '-');
  const path = resolve(directory, `eval-${timestamp}.json`);
  await mkdir(directory, { recursive: true });
  await writeFile(path, `${JSON.stringify(safeReport, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  });
  return path;
}

async function main() {
  process.stderr.write('[evals] validating evaluation configuration\n');
  if (process.env['GENIE_EVAL_ALLOW_TEST_MUTATIONS'] !== 'YES') {
    throw new Error(
      'Set GENIE_EVAL_ALLOW_TEST_MUTATIONS=YES only for a dedicated local evaluation account; each case updates its profile and clears its cart.',
    );
  }
  const databaseUrl = validateEvaluationDatabaseTarget(process.env['TEST_DATABASE_URL']);
  const token = process.env['GENIE_EVAL_SESSION_TOKEN'];
  if (!token || !/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
    throw new Error(
      'Set GENIE_EVAL_SESSION_TOKEN to a valid dedicated local test account session.',
    );
  }
  const expectedUserId = process.env['GENIE_EVAL_USER_ID'];
  if (!expectedUserId?.trim() || expectedUserId.length > 100) {
    throw new Error('Set GENIE_EVAL_USER_ID to the dedicated local evaluation account ID.');
  }

  const webUrl = localUrl(
    process.env['GENIE_EVAL_WEB_URL'] ?? 'http://localhost:3000',
    'GENIE_EVAL_WEB_URL',
  );
  const commerceUrl = localUrl(
    process.env['GENIE_EVAL_COMMERCE_URL'] ?? 'http://localhost:4000',
    'GENIE_EVAL_COMMERCE_URL',
  );
  const mcpUrl = localUrl(
    process.env['GENIE_EVAL_MCP_URL'] ?? 'http://localhost:4100/mcp',
    'GENIE_EVAL_MCP_URL',
  );
  const configuredMcpUrl = process.env['MCP_SERVER_URL'];
  if (configuredMcpUrl && localUrl(configuredMcpUrl, 'MCP_SERVER_URL').href !== mcpUrl.href) {
    throw new Error('GENIE_EVAL_MCP_URL must match the local MCP_SERVER_URL.');
  }
  process.stderr.write('[evals] evaluation configuration validated\n');
  const dataset = await startupStage('dataset load', () =>
    withEvaluationTimeout('Dataset load', httpRequestTimeoutMs, () => loadEvaluationDataset()),
  );
  if (dataset.cases.length < 25) {
    console.log(
      JSON.stringify(
        {
          executionTimestamp: new Date().toISOString(),
          datasetVersion: dataset.datasetVersion,
          totalCases: dataset.totalCases,
          casesExecuted: 0,
          casesSkipped: dataset.skippedCases.length,
          casesUnscored: 0,
          skippedCaseDetails: dataset.skippedCases,
          abortReason: `Only ${dataset.cases.length} valid cases remain; at least 25 are required.`,
        },
        null,
        2,
      ),
    );
    throw new Error(
      `Only ${dataset.cases.length} valid evaluation cases remain; at least 25 are required.`,
    );
  }
  const prisma = createPrismaClient(databaseUrl);
  let savedProfile: SavedProfile | null = null;
  let userId: string | null = null;

  try {
    await startupStage('test database connection', () =>
      withEvaluationTimeout('Test database connection', httpRequestTimeoutMs, async () => {
        await prisma.$connect();
      }),
    );
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const session = await startupStage('evaluation session verification', () =>
      withEvaluationTimeout('Evaluation session verification', httpRequestTimeoutMs, () =>
        prisma.authSession.findUnique({
          where: { tokenHash },
          select: { userId: true, expiresAt: true, revokedAt: true },
        }),
      ),
    );
    if (!session || session.revokedAt || session.expiresAt <= new Date()) {
      throw new Error('Evaluation session is not active in the local test database.');
    }
    userId = session.userId;
    if (userId !== expectedUserId) {
      throw new Error('Evaluation session does not belong to GENIE_EVAL_USER_ID.');
    }

    const auth = await startupStage('Commerce API authentication', () =>
      requestJson(new URL('/api/auth/me', commerceUrl), token),
    );
    const user = auth['user'];
    if (
      typeof user !== 'object' ||
      user === null ||
      !('id' in user) ||
      user['id'] !== userId ||
      !('profile' in user)
    ) {
      throw new Error('Local commerce API did not authenticate the test database session.');
    }
    savedProfile = savedProfileFromAuthResponse(auth);
    await verifyMcpSession(mcpUrl, token);

    let report: Awaited<ReturnType<typeof runEvaluationCases>> | null = null;
    let evaluationError: unknown;
    try {
      await startupStage('evaluation cases and account cleanup', () =>
        withEvaluationAccount(
          savedProfile,
          {
            clearCart: () => clearTestCart(commerceUrl, token),
            restoreProfile: async (profile) => {
              await updateTestProfile(commerceUrl, token, profile);
              const restored = await requestJson(new URL('/api/auth/me', commerceUrl), token);
              const restoredUser = restored['user'];
              if (!isRecord(restoredUser) || !profileMatches(restoredUser['profile'], profile)) {
                throw new Error(
                  'Original profile restoration was not confirmed by the commerce API.',
                );
              }
            },
          },
          async () => {
            report = await runEvaluationCases(
              dataset.cases,
              (intent) => executeChatCase(webUrl, commerceUrl, token, intent),
              {
                totalCases: dataset.totalCases,
                skippedCases: dataset.skippedCases,
                onProgress: writeEvaluationProgress,
              },
            );
            return report;
          },
        ),
      );
    } catch (error) {
      evaluationError = error;
    }
    if (report) {
      const safeReport = sanitizeEvaluationReport(addDatasetReportMetadata(report, dataset));
      const reportPath = await persistEvaluationReport(safeReport);
      process.stderr.write(`[evals] report saved: reports/evals/${basename(reportPath)}\n`);
      console.log(JSON.stringify(safeReport, null, 2));
    }
    if (evaluationError) throw evaluationError;
  } finally {
    await startupStage('test database cleanup', () =>
      withEvaluationTimeout('Test database cleanup', httpRequestTimeoutMs, async () => {
        await prisma.$disconnect();
      }),
    );
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch((error: unknown) => {
    const name = error instanceof Error ? error.name : 'UnknownError';
    const message =
      name === 'Error' || name === 'TypeError'
        ? (error as Error).message
        : 'Evaluation failed; check the report and local service logs for details.';
    console.error(`[evals] ${message}`);
    process.exitCode = 1;
  });
}
