// Domain errors with a stable code; app.ts maps each code to an HTTP status.

export type LedgerErrorCode =
  | 'UNBALANCED'
  | 'UNKNOWN_ACCOUNT'
  | 'ACCOUNT_NOT_POSTABLE'
  | 'DUPLICATE_EXTERNAL_REF'
  | 'OCCURRENCE_NOT_SCHEDULED'
  | 'INVALID_SCHEDULE'
  | 'CARD_CYCLE_UNKNOWN'
  | 'INVALID_CYCLE'
  | 'UNKNOWN_CYCLE'
  | 'UNKNOWN_TRANSACTION'
  | 'CANNOT_REVERSE'
  | 'INVALID_EDIT'
  | 'UNKNOWN_SCHEDULE'
  | 'UNKNOWN_OCCURRENCE'
  | 'DUPLICATE_ALIAS'
  | 'UNKNOWN_SCENARIO'
  | 'INVALID_SCENARIO';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}
