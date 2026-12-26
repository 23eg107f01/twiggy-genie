const postgresIntegerMax = 2_147_483_647;

export type RestaurantFeeChangeArgs = {
  restaurantId: string;
  feeCents: number;
  changeReference: string;
};

export type RestaurantFeeRecord = {
  id: string;
  name: string;
  deliveryFeeCents: number | null;
};

export type RestaurantFeeTransaction = {
  authenticatedPrincipal(): Promise<string>;
  findById(restaurantId: string): Promise<RestaurantFeeRecord | null>;
  updateFee(restaurantId: string, feeCents: number): Promise<RestaurantFeeRecord>;
};

export type RestaurantFeeStore = {
  transaction<T>(operation: (transaction: RestaurantFeeTransaction) => Promise<T>): Promise<T>;
};

export type RestaurantFeeAuditEvent = {
  event: 'restaurant.delivery_fee.configured';
  occurredAt: string;
  operator: string;
  changeReference: string;
  restaurant: { id: string; name: string };
  previousFeeCents: number | null;
  newFeeCents: number;
};

function requiredText(value: string, name: string, maximumLength: number): string {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > maximumLength ||
    /[\u0000-\u001f\u007f]/.test(normalized)
  ) {
    throw new Error(
      `${name} is required and must be a printable value of at most ${maximumLength} characters.`,
    );
  }
  return normalized;
}

const principalPattern = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

export function parseAuthorizedRestaurantFeePrincipals(
  value: string | undefined,
): ReadonlySet<string> {
  if (value === undefined || value.trim() === '') {
    throw new Error(
      'RESTAURANT_FEE_OPERATOR_PRINCIPALS must configure at least one PostgreSQL role.',
    );
  }
  const entries = value.split(',').map((principal) => principal.trim());
  if (
    entries.some((principal) => !principalPattern.test(principal)) ||
    new Set(entries).size !== entries.length
  ) {
    throw new Error(
      'RESTAURANT_FEE_OPERATOR_PRINCIPALS contains an invalid or duplicate PostgreSQL role name.',
    );
  }
  return new Set(entries);
}

function verifyAuthorizedPrincipal(
  principal: string,
  authorizedPrincipals: ReadonlySet<string>,
): string {
  if (!principalPattern.test(principal)) {
    throw new Error('PostgreSQL authenticated principal is missing or invalid.');
  }
  if (authorizedPrincipals.size === 0 || !authorizedPrincipals.has(principal)) {
    throw new Error(
      'The authenticated PostgreSQL principal is not authorized to configure restaurant fees.',
    );
  }
  return principal;
}

export function parseFeeInrToCents(value: string): number {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) {
    throw new Error('Fee must be a non-negative INR amount with at most two decimal places.');
  }
  const [rupees, paise = ''] = value.split('.');
  const cents = BigInt(rupees!) * 100n + BigInt((paise + '00').slice(0, 2));
  if (cents > BigInt(postgresIntegerMax)) {
    throw new Error('Fee exceeds the maximum supported INR amount.');
  }
  return Number(cents);
}

export function parseRestaurantFeeArgs(argv: string[]): RestaurantFeeChangeArgs {
  const values = new Map<string, string>();
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === '--apply') {
      if (apply) throw new Error('The --apply flag may only be provided once.');
      apply = true;
      continue;
    }
    if (!['--restaurant-id', '--fee-inr', '--change-reference'].includes(flag)) {
      throw new Error(`Unknown option: ${flag}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`A value is required for ${flag}.`);
    if (values.has(flag)) throw new Error(`${flag} may only be provided once.`);
    values.set(flag, value);
    index += 1;
  }
  if (!apply) throw new Error('No changes were made. Pass --apply to configure the fee.');

  return {
    restaurantId: requiredText(values.get('--restaurant-id') ?? '', 'Restaurant ID', 100),
    feeCents: parseFeeInrToCents(values.get('--fee-inr') ?? ''),
    changeReference: requiredText(values.get('--change-reference') ?? '', 'Change reference', 120),
  };
}

export async function applyRestaurantDeliveryFeeChange(
  store: RestaurantFeeStore,
  input: RestaurantFeeChangeArgs,
  authorizedPrincipals: ReadonlySet<string>,
  now: () => Date = () => new Date(),
): Promise<RestaurantFeeAuditEvent> {
  const restaurantId = requiredText(input.restaurantId, 'Restaurant ID', 100);
  const changeReference = requiredText(input.changeReference, 'Change reference', 120);
  if (
    !Number.isSafeInteger(input.feeCents) ||
    input.feeCents < 0 ||
    input.feeCents > postgresIntegerMax
  ) {
    throw new Error('Fee must be a non-negative INR amount representable in integer paise.');
  }

  return store.transaction(async (transaction) => {
    const operator = verifyAuthorizedPrincipal(
      await transaction.authenticatedPrincipal(),
      authorizedPrincipals,
    );
    const current = await transaction.findById(restaurantId);
    if (!current) throw new Error(`Restaurant ${restaurantId} was not found.`);
    const updated = await transaction.updateFee(restaurantId, input.feeCents);
    if (updated.deliveryFeeCents !== input.feeCents) {
      throw new Error('The database did not persist the requested delivery fee.');
    }
    return {
      event: 'restaurant.delivery_fee.configured',
      occurredAt: now().toISOString(),
      operator,
      changeReference,
      restaurant: { id: updated.id, name: updated.name },
      previousFeeCents: current.deliveryFeeCents,
      newFeeCents: updated.deliveryFeeCents,
    };
  });
}
