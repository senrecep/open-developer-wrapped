> **DRAFT - requires legal review before publication.** How a hosted ODW instance handles requests to remove a
> person's data, and what removal does not cover. Fill in the `<placeholders>`, have it reviewed, then publish it
> (or merge it into your privacy policy). The instance's own page `/privacy/erasure` (shown with
> `ODW_PUBLIC_LOOKUP=on`) gives the short version and your `ODW_OPERATOR_CONTACT`.

# Removing your data

Last updated: `<date>`

## If you can sign in

1. Sign in with the provider account you want removed.
2. On your account page choose **Remove me from the public lookup**. Lookups of the account then answer "not found",
   and the copies stored for the lookup are deleted. The removal stays in place, also if you delete your account
   here; you can lift it yourself with "Allow the public lookup again".
3. To delete your account, sessions, claim, generated reports and published pages, open your account settings and
   choose **Delete my account**.

A Bitbucket account has no public lookup, so step 2 does not apply to it; step 3 deletes its own report.

## If you cannot sign in, or want us to do it

Write to `<operator contact>` and name the provider and the username, profile link or account id. We may ask you to
show that the account is yours, for example `<verification method>`. We answer within `<response time>`.

The operator then runs `odw lookup block`:

- a GitHub or GitLab account by login or numeric id (`odw lookup block <login>`, `--provider`, `--id`, or
  `<provider>:<numeric id>`);
- a Bitbucket account by its account UUID (`odw lookup block bitbucket:{uuid}`). It can then no longer generate its
  own report, and a generation already running fails without storing its result.

Every block and unblock is recorded in the audit log. `odw lookup list` shows the block list.

## What removal does not cover

- **The block list.** To keep the account out, the block list keeps the provider, the numeric account id or account
  UUID, the reason and the time. It survives a data wipe on purpose. We delete it only if you ask us to let the
  account be looked up again.
- **Audit records.** Each lookup that asked a provider was recorded with the account's numeric id (never the login).
  These records are append-only and are deleted 12 months after they were written.
- **Caches.** A CDN in front of the instance may serve a copy for up to 10 minutes after the block, unless we purge it.
- **Backups.** Backups made before the removal keep the data until they are rotated out (`<backup retention>`).
- **A report you already generated with Bitbucket.** An operator block stops new generations; delete the stored
  report with "Delete my account".
- **The providers.** We do not change anything at GitHub, GitLab or Bitbucket. To revoke the access you gave this
  instance, use your provider account settings.
