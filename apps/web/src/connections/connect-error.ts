import { ApiError, errorMessage } from "../api-client";
import { checkFailureMessage } from "../capability-presentation";

/**
 * Text for a failed connect attempt (token form, device flow): the provider-specific explanation when the code has
 * one (e.g. the minimum supported version of a self-managed instance), otherwise the generic error message.
 */
export function connectErrorMessage(providerId: string, e: unknown): string {
  const specific = e instanceof ApiError ? checkFailureMessage(providerId, e.code) : null;
  return specific ?? errorMessage(e);
}
