import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../packages/database/src/index.js';
import { getTestDatabaseUrl } from '../packages/database/src/test-database-url.js';
import { createPrismaRestaurantFeeStore } from '../scripts/configure-restaurant-delivery-fee.js';
import {
  applyRestaurantDeliveryFeeChange,
  parseAuthorizedRestaurantFeePrincipals,
  type RestaurantFeeStore,
} from '../scripts/restaurant-delivery-fee.js';

type ConnectionTarget = {
  url: string;
  username: string;
};

function validateConnectionTarget(value: string | undefined, label: string): ConnectionTarget {
  if (!value) throw new Error(`${label} is required for the opt-in delivery-fee integration test.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid local PostgreSQL URL.`);
  }
  let databaseName: string;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error(`${label} must target localhost:5432/twiggy_genie_test.`);
  }
  const username = decodeURIComponent(url.username);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname.toLowerCase()) ||
    url.port !== '5432' ||
    databaseName !== 'twiggy_genie_test' ||
    !username ||
    !url.password
  ) {
    throw new Error(`${label} must target localhost:5432/twiggy_genie_test with credentials.`);
  }
  return { url: value, username };
}

const enabled = process.env['RUN_RESTAURANT_FEE_INTEGRATION'] === 'YES';
const integrationConfig = enabled
  ? (() => {
      const migrationOwner = validateConnectionTarget(getTestDatabaseUrl(), 'TEST_DATABASE_URL');
      const operator = validateConnectionTarget(
        process.env['RESTAURANT_FEE_TEST_OPERATOR_URL'],
        'RESTAURANT_FEE_TEST_OPERATOR_URL',
      );
      const ordinary = validateConnectionTarget(
        process.env['RESTAURANT_FEE_TEST_APP_URL'],
        'RESTAURANT_FEE_TEST_APP_URL',
      );
      const allowlist = parseAuthorizedRestaurantFeePrincipals(
        process.env['RESTAURANT_FEE_OPERATOR_PRINCIPALS'],
      );
      if (
        new Set([migrationOwner.username, operator.username, ordinary.username]).size !== 3 ||
        !allowlist.has(operator.username) ||
        allowlist.has(ordinary.username)
      ) {
        throw new Error(
          'Integration test requires three distinct database roles, with only the operator role allowlisted.',
        );
      }
      return { migrationOwner, operator, ordinary, allowlist };
    })()
  : null;

const integration = enabled ? describe : describe.skip;
const fixtureFeeCents = 0;
integration('PostgreSQL restaurant delivery-fee authorization', () => {
  let owner: PrismaClient;
  let operator: PrismaClient;
  let ordinary: PrismaClient;
  let restaurantId: string;

  beforeAll(async () => {
    if (!integrationConfig) throw new Error('Integration test configuration is unavailable.');
    owner = createPrismaClient(integrationConfig.migrationOwner.url);
    operator = createPrismaClient(integrationConfig.operator.url);
    ordinary = createPrismaClient(integrationConfig.ordinary.url);
    await Promise.all([owner.$connect(), operator.$connect(), ordinary.$connect()]);
    const targets = await Promise.all(
      [owner, operator, ordinary].map(
        (client) =>
          client.$queryRaw<
            Array<{
              database: string;
              port: number | null;
              serverAddress: string | null;
              principal: string;
            }>
          >`
          SELECT current_database() AS database,
                 inet_server_port() AS port,
                 inet_server_addr()::text AS "serverAddress",
                 session_user::text AS principal
        `,
      ),
    );
    for (const [index, target] of targets.entries()) {
      const serverAddress = target[0]?.serverAddress?.split('/')[0].toLowerCase();
      if (
        target.length !== 1 ||
        target[0]?.database !== 'twiggy_genie_test' ||
        target[0]?.port !== 5432 ||
        !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(serverAddress ?? '') ||
        target[0]?.principal !==
          [
            integrationConfig.migrationOwner.username,
            integrationConfig.operator.username,
            integrationConfig.ordinary.username,
          ][index]
      ) {
        throw new Error(
          'Connected database identity does not match the validated local test target; no fixture was written.',
        );
      }
    }

    restaurantId = `FEE_TEST_${randomUUID()}`;
    await owner.restaurant.create({
      data: {
        id: restaurantId,
        name: 'Delivery fee integration fixture',
        city: 'Bengaluru',
        deliveryFeeCents: fixtureFeeCents,
      },
    });
  }, 30_000);

  afterAll(async () => {
    if (owner && restaurantId) {
      await owner.restaurant.deleteMany({ where: { id: restaurantId } });
    }
    await Promise.all([owner?.$disconnect(), operator?.$disconnect(), ordinary?.$disconnect()]);
  });

  it('identifies actual session_user and authorizes only the dedicated operator role', async () => {
    const operatorIdentity = await operator.$transaction(async (transaction) => {
      const rows = await transaction.$queryRaw<Array<{ principal: string }>>`
        SELECT session_user::text AS principal
      `;
      return rows.length === 1 ? rows[0]?.principal : undefined;
    });
    expect(operatorIdentity).toBe(integrationConfig!.operator.username);

    const store = createPrismaRestaurantFeeStore((operation) =>
      operator.$transaction(async (transaction) => {
        const before = await transaction.$queryRaw<Array<{ backendPid: number }>>`
          SELECT pg_backend_pid() AS "backendPid"
        `;
        const result = await operation(transaction);
        const after = await transaction.$queryRaw<Array<{ backendPid: number }>>`
          SELECT pg_backend_pid() AS "backendPid"
        `;
        expect(before[0]?.backendPid).toBe(after[0]?.backendPid);
        return result;
      }),
    );
    let committed = false;
    const commitObservedStore: RestaurantFeeStore = {
      transaction: async (operation) => {
        const result = await store.transaction(operation);
        committed = true;
        return result;
      },
    };
    const audit = await applyRestaurantDeliveryFeeChange(
      commitObservedStore,
      {
        restaurantId,
        feeCents: 1250,
        changeReference: 'fee-auth-integration-success',
      },
      integrationConfig!.allowlist,
    );

    expect(committed).toBe(true);
    expect(audit.operator).toBe(operatorIdentity);
    expect(
      (await owner.restaurant.findUniqueOrThrow({ where: { id: restaurantId } })).deliveryFeeCents,
    ).toBe(1250);
  }, 30_000);

  it('rejects the ordinary application principal before attempting a restaurant update', async () => {
    const ordinaryStore = createPrismaRestaurantFeeStore((operation) =>
      ordinary.$transaction(operation),
    );
    await expect(
      applyRestaurantDeliveryFeeChange(
        ordinaryStore,
        {
          restaurantId,
          feeCents: 1500,
          changeReference: 'fee-auth-integration-rejected',
        },
        integrationConfig!.allowlist,
      ),
    ).rejects.toThrow('not authorized');
    expect(
      (await owner.restaurant.findUniqueOrThrow({ where: { id: restaurantId } })).deliveryFeeCents,
    ).toBe(1250);
  }, 30_000);

  it('rolls back an updated fee and withholds the audit result when commit fails', async () => {
    const store = createPrismaRestaurantFeeStore((operation) => operator.$transaction(operation));
    let auditCreatedInsideTransaction = false;
    const rollbackStore: RestaurantFeeStore = {
      transaction: (operation) =>
        store.transaction(async (transaction) => {
          const audit = await operation(transaction);
          auditCreatedInsideTransaction = audit.event === 'restaurant.delivery_fee.configured';
          throw new Error('forced integration rollback');
        }),
    };

    await expect(
      applyRestaurantDeliveryFeeChange(
        rollbackStore,
        {
          restaurantId,
          feeCents: 1750,
          changeReference: 'fee-auth-integration-rollback',
        },
        integrationConfig!.allowlist,
      ),
    ).rejects.toThrow('forced integration rollback');

    expect(auditCreatedInsideTransaction).toBe(true);
    expect(
      (await owner.restaurant.findUniqueOrThrow({ where: { id: restaurantId } })).deliveryFeeCents,
    ).toBe(1250);
  }, 30_000);
});
