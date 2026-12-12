export type ErrorCode =
  | 'PERMISSION_DENIED'
  | 'SELF_APPROVAL'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'NOT_PENDING'
  | 'INVALID_INPUT';

/** A refusal with a reason. Every one of these is written to the audit log. */
export class DeskError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DeskError';
    this.code = code;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message, ...this.details };
  }
}
