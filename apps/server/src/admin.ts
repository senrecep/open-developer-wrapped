import type { DatabaseHandle } from '@odw/db';
import { generateRandomString, hashPassword } from 'better-auth/crypto';
import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** Display name bounds, shared by admin creation and Better Auth's update-user. */
export const adminNameSchema = z.string().trim().min(1).max(100);

/** Admin account input, shared by `POST /api/setup/admin` and `odw admin create`. */
export const adminInputSchema = z.object({
  name: adminNameSchema,
  email: z
    .string()
    .trim()
    .max(254)
    .pipe(z.email())
    .transform((e) => e.toLowerCase()),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
});

export type AdminInput = z.input<typeof adminInputSchema>;

export type CreateAdminResult = { status: 'created'; userId: string } | { status: 'exists' };

/** Names of the fields that failed validation (never their values). */
export function invalidAdminFields(input: unknown): string[] {
  const r = adminInputSchema.safeParse(input);
  if (r.success) return [];
  return [...new Set(r.error.issues.map((i) => String(i.path[0] ?? 'body')))];
}

/**
 * Creates the single admin account (role `owner`) directly in the Better Auth tables, bypassing `disableSignUp`
 * (report §11.1). Callers: the setup-token route and the `odw admin create` CLI only: they are the only code paths
 * that create an owner. Any other user row gets the column default `user`.
 *
 * The "no owner exists" check and both inserts run in one `BEGIN IMMEDIATE` transaction, so two concurrent callers
 * (two requests, or the CLI racing the server) cannot both create an admin. The password is hashed with Better
 * Auth's own `hashPassword`, so Better Auth's email sign-in verifies it unchanged.
 *
 * Throws a ZodError (field names only) when the input is invalid.
 */
export async function createAdmin(handle: DatabaseHandle, input: AdminInput, now: () => Date = () => new Date()): Promise<CreateAdminResult> {
  const data = adminInputSchema.parse(input);
  if (countOwners(handle) > 0) return { status: 'exists' };
  const passwordHash = await hashPassword(data.password);
  const userId = generateRandomString(32, 'a-z', 'A-Z', '0-9');
  const accountId = generateRandomString(32, 'a-z', 'A-Z', '0-9');
  const ts = now().getTime();

  const { sqlite } = handle;
  const insertUser = sqlite.prepare(
    `INSERT INTO "user" (id, name, email, email_verified, image, created_at, updated_at, role) VALUES (?, ?, ?, 0, NULL, ?, ?, 'owner')`,
  );
  const insertAccount = sqlite.prepare(
    `INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, 'credential', ?, ?, ?, ?)`,
  );
  const tx = sqlite.transaction((): CreateAdminResult => {
    if (countOwners(handle) > 0) return { status: 'exists' };
    insertUser.run(userId, data.name, data.email, ts, ts);
    insertAccount.run(accountId, userId, userId, passwordHash, ts, ts);
    return { status: 'created', userId };
  });
  return tx.immediate();
}

/**
 * Owners only: a `user` row (an OAuth account) never counts as the instance admin, so a stray one cannot block setup.
 * Better Auth refuses OAuth user creation until an owner exists (auth.ts), so such a row is not expected.
 */
function countOwners(handle: DatabaseHandle): number {
  const row = handle.sqlite.prepare(`SELECT count(*) AS n FROM "user" WHERE role = 'owner'`).get() as { n: number } | undefined;
  return row?.n ?? 0;
}
