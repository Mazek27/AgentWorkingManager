export class NotFoundError extends Error {
  readonly status = 404;
  constructor(entity: string, id: string) {
    super(`${entity} not found: ${id}`);
    this.name = 'NotFoundError';
  }
}

/** Input that passed schema validation but is rejected by a domain rule (e.g. a blocked webhook URL); 400. */
export class InvalidInputError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

export class ConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/**
 * An external service (GitHub) failed or is unavailable: 502 for an upstream error (rejected token, rate limit,
 * not found upstream, unreachable), 503 when the integration is disabled or not configured. Messages never
 * contain credentials.
 */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503 = 502,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}
