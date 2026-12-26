export class EvaluationTimeoutError extends Error {
  constructor(
    readonly stage: string,
    timeoutMs: number,
  ) {
    super(`${stage} timed out after ${timeoutMs} ms.`);
    this.name = 'TimeoutError';
  }
}

export async function withEvaluationTimeout<T>(
  stage: string,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Timeout must be a positive finite number.');
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new EvaluationTimeoutError(stage, timeoutMs);
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      Promise.resolve().then(() => operation(controller.signal)),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
