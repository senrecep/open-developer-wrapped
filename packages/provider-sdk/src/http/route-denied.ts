// The one error type the HTTP guards throw. The message carries the code only: never a URL, query value or header.

export type RouteDeniedCode =
  | 'route_not_allowed'
  | 'query_not_allowed'
  | 'credential_in_query'
  | 'host_mismatch'
  | 'redirect_denied'
  | 'graphql_document_not_allowed'
  | 'insecure_base_url'
  | 'forbidden_address';

export class RouteDeniedError extends Error {
  override readonly name = 'RouteDeniedError';
  readonly code: RouteDeniedCode;

  constructor(code: RouteDeniedCode) {
    super(`request denied: ${code}`);
    this.code = code;
  }
}

export function isRouteDeniedError(e: unknown): e is RouteDeniedError {
  return e instanceof RouteDeniedError;
}
