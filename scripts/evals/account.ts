export async function withEvaluationAccount<T, Profile>(
  originalProfile: Profile,
  actions: {
    clearCart: () => Promise<void>;
    restoreProfile: (profile: Profile) => Promise<void>;
  },
  execute: () => Promise<T>,
): Promise<T> {
  let result: T | undefined;
  let executionFailed = false;
  let executionError: unknown;
  try {
    result = await execute();
  } catch (error) {
    executionFailed = true;
    executionError = error;
  }

  const cleanupErrors: unknown[] = [];
  try {
    await actions.clearCart();
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    await actions.restoreProfile(originalProfile);
  } catch (error) {
    cleanupErrors.push(error);
  }

  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      executionFailed ? [executionError, ...cleanupErrors] : cleanupErrors,
      'Evaluation account cleanup could not fully clear the cart and restore the original profile.',
    );
  }
  if (executionFailed) throw executionError;
  return result as T;
}
