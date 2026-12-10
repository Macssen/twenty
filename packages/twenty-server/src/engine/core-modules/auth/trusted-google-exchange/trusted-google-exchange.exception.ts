export type TrustedGoogleExchangeErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_SERVICE_CREDENTIAL'
  | 'INVALID_BODY'
  | 'INVALID_ID_TOKEN'
  | 'ID_TOKEN_ALREADY_USED'
  | 'INVALID_REFRESH_TOKEN'
  | 'USER_NOT_WORKSPACE_MEMBER'
  | 'EMAIL_NOT_VERIFIED'
  | 'TWO_FACTOR_AUTHENTICATION_REQUIRED'
  | 'INTERNAL_ERROR';

export class TrustedGoogleExchangeException extends Error {
  constructor(
    public readonly code: TrustedGoogleExchangeErrorCode,
    public readonly status: 400 | 401 | 403 | 404 | 500,
    message: string,
  ) {
    super(message);
    this.name = 'TrustedGoogleExchangeException';
  }
}
