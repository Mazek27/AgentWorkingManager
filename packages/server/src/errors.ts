/** `Task not found: <id>`, or with a hint `Task not found: <id> (deleted; restore_task to undo)`. */
export class NotFoundError extends Error {
  readonly status = 404;
  constructor(entity: string, id: string, hint?: string) {
    super(`${entity} not found: ${id}${hint ? ` (${hint})` : ''}`);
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

/** The caller may not do this (e.g. a non-owner managing project access, an agent or a non-admin changing gate commands); 403. */
export class ForbiddenError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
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

/** Hint of the NotFoundError for a task in the trash (CONTRACT "Soft delete"). */
export const DELETED_TASK_HINT = 'deleted; restore_task to undo';
/** Hint of the NotFoundError for a subtask in the trash. */
export const DELETED_SUBTASK_HINT = 'deleted; restore_task with subtaskId to undo';
