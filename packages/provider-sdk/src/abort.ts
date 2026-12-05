// AbortSignal helpers: every cancellation surfaces as a DOMException named 'AbortError', whatever reason was given.

/** True for an AbortError (DOMException or any error named 'AbortError'). */
export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

/** The signal's reason when it already is an AbortError, else a fresh AbortError. */
export function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && isAbortError(reason)) return reason;
  return new DOMException('The operation was aborted', 'AbortError');
}

/** Throws an AbortError when the signal is aborted. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal);
}
