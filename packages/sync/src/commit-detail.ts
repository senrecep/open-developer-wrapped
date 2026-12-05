// The message- and verification-derived observation columns, built one way for a full commit listing (§12.4 step 4)
// and for the detail a stats batch carries back to a promoted row, so both paths store identical values.
import type { CommitVerification } from '@odw/provider-sdk';
import { parseCommitMessage } from './message.js';
import type { ObservationRow } from './observation.js';
import { sensitiveSettings, type Store } from './store.js';

/** Message columns: the parsed facts always, the text only when the user chose to store messages. */
export function messageColumns(
  store: Store,
  message: string | null,
): { message: ObservationRow['message']; coAuthors: ObservationRow['coAuthors'] } {
  const keepMessage = message !== null && sensitiveSettings(store).commitMessage === 'store';
  const parsed = message === null ? null : parseCommitMessage(message);
  return {
    message: {
      mode: keepMessage ? 'stored' : 'not_collected',
      text: keepMessage ? message : null,
      len: parsed?.length ?? 0,
      conventionalType: parsed?.conventionalType ?? null,
    },
    coAuthors: {
      status: parsed === null ? 'not_collected' : 'available',
      reason: null,
      json: parsed === null ? null : JSON.stringify(parsed.coAuthors),
    },
  };
}

/** Verification columns; an absent answer is `not_collected`. */
export function verificationColumns(v: CommitVerification | undefined): ObservationRow['verification'] {
  if (v === undefined) return { status: 'not_collected', reason: null, verified: null, verifiedReason: null };
  if (v.status === 'unavailable') return { status: 'unavailable', reason: v.reason, verified: null, verifiedReason: null };
  if (v.status === 'not_collected') return { status: 'not_collected', reason: v.reason ?? null, verified: null, verifiedReason: null };
  return { status: 'available', reason: null, verified: v.value.verified ? 1 : 0, verifiedReason: v.value.reason ?? null };
}
