# DKG Mini auth worker

Cloudflare Worker with a D1 database: email codes, key accounts and handles.
Its only client is the local daemon. Browser requests are refused.

## Deploying

Order matters. Do not skip or reorder these steps.

1. Set the secret once: `wrangler secret put AUTH_PEPPER`, at least 32 random
   characters (for example from `openssl rand -hex 32`). Without it the worker
   answers `503 AUTH_UNCONFIGURED`. Changing it later invalidates outstanding
   codes and resets rate limits.
2. Apply the migrations: `wrangler d1 migrations apply opendkg-auth --remote`.
   Take a D1 backup or note the Time Travel bookmark first.
3. Immediately after: `pnpm build`, then `wrangler deploy`.

The new code needs migration 0003, so it must not be deployed before step 2.
Between steps 2 and 3, the previous version answers 500 to a second code request
for an address that still has a live code.

`wrangler.jsonc` declares an hourly cron trigger that deletes expired codes, key
challenges and rate-limit counters older than 24 hours.

## Settings

| Name | Meaning |
|---|---|
| `AUTH_PEPPER` | Secret. Keys the hashes of stored codes and rate-limit identifiers. |
| `MAIL_DAILY_CAP` | Real verification emails per 24 hours, all users together. Default 1000. |
| `DEV_RETURN_OTP` | `1` returns the code in the reply, only when no mail provider is configured and the host is not `auth.opendkg.org`. |

Reserved handles are not available to new accounts. Accounts that already hold
one keep it.

## Local development

With the production route in `wrangler.jsonc`, `wrangler dev` presents the
request host as `auth.opendkg.org`, where `DEV_RETURN_OTP` is refused. The file
also binds Cloudflare Email, so `wrangler dev --local` uses that provider and
writes each simulated email to a file named in its log. Put a test
`AUTH_PEPPER` in `.dev.vars` and read the code from that file. To use
`DEV_RETURN_OTP` instead, remove the `send_email` binding in a local copy of the
config and run with `--host 127.0.0.1`.
