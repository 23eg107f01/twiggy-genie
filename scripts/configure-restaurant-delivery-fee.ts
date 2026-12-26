import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPrismaClient, type Prisma } from '../packages/database/src/index.js';
import {
  applyRestaurantDeliveryFeeChange,
  parseAuthorizedRestaurantFeePrincipals,
  parseRestaurantFeeArgs,
  type RestaurantFeeStore,
} from './restaurant-delivery-fee.js';

type FeeTransactionRunner = <T>(
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>;

export function createPrismaRestaurantFeeStore(
  runTransaction: FeeTransactionRunner,
): RestaurantFeeStore {
  return {
    transaction: (operation) =>
      runTransaction((transaction) =>
        operation({
          authenticatedPrincipal: async () => {
            const rows = await transaction.$queryRaw<Array<{ principal: string }>>`
              SELECT session_user::text AS principal
            `;
            if (rows.length !== 1 || typeof rows[0]?.principal !== 'string') {
              throw new Error('Could not verify the authenticated PostgreSQL principal.');
            }
            return rows[0].principal;
          },
          findById: async (restaurantId) =>
            transaction.restaurant.findUnique({
              where: { id: restaurantId },
              select: { id: true, name: true, deliveryFeeCents: true },
            }),
          updateFee: async (restaurantId, feeCents) =>
            transaction.restaurant.update({
              where: { id: restaurantId },
              data: { deliveryFeeCents: feeCents },
              select: { id: true, name: true, deliveryFeeCents: true },
            }),
        }),
      ),
  };
}

function sanitizedDatabaseTarget(connectionString: string) {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_URL is invalid; expected a PostgreSQL connection URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL must use the PostgreSQL protocol.');
  }
  return {
    host: url.hostname,
    port: url.port || '5432',
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

function redactConnectionUrls(message: string) {
  return message.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, 'postgresql://[REDACTED]');
}

async function main(argv: string[]) {
  const input = parseRestaurantFeeArgs(argv);
  const authorizedPrincipals = parseAuthorizedRestaurantFeePrincipals(
    process.env['RESTAURANT_FEE_OPERATOR_PRINCIPALS'],
  );
  const connectionString = process.env['RESTAURANT_FEE_DATABASE_URL'];
  if (!connectionString) {
    throw new Error('RESTAURANT_FEE_DATABASE_URL is required; no changes were made.');
  }
  const target = sanitizedDatabaseTarget(connectionString);
  process.stdout.write(`${JSON.stringify({ event: 'restaurant.delivery_fee.target', target })}\n`);

  const prisma = createPrismaClient(connectionString);
  try {
    const store = createPrismaRestaurantFeeStore((operation) => prisma.$transaction(operation));
    const auditEvent = await applyRestaurantDeliveryFeeChange(store, input, authorizedPrincipals);
    process.stdout.write(`${JSON.stringify(auditEvent)}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  void main(process.argv.slice(2)).catch((error: unknown) => {
    const message =
      error instanceof Error
        ? redactConnectionUrls(error.message)
        : 'Unexpected configuration error.';
    process.stderr.write(`Restaurant fee configuration failed: ${message}\n`);
    process.exitCode = 1;
  });
}
