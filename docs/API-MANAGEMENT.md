# Telegram API management

Apply migration 0014 to every rewards database before updating the Worker.
Existing keys need customer:email enabled in API Settings under user permissions
for email lookup, alongside each action permission. This grants access by verified
email within the owner database. A first purchase by email creates a customer if needed. Identity edits remain in Telegram.

## Access and isolation

The configured ADMIN_TELEGRAM_ID remains the sole administrator. Verify that
secret privately before activation. The existing DB binding remains the
administrator's customer database. No customer is copied into CONTROL_DB.
A member receives one dedicated D1 binding and one active API key. Only
approved members can use the personal menu if API_MEMBERS_ENABLED is set to
true. The default is false. Existing bot customer commands remain admin-only.
There is no public registration.

The management database contains assignments, settings, encrypted keys,
audit records, receipt deduplication IDs and request counters. Authentication
uses the key digest. The key is also encrypted with AES-GCM for private
reveal. Keep API_KEY_ENCRYPTION_SECRET separate from database backups.
Changing that secret prevents revealing old keys. Regenerate affected keys.
Never send a key in a command or a URL. The bot attempts to delete the
private reveal message after 15 seconds. Telegram delivery and deletion
are best effort. Delete any remaining copy manually.

## Local setup

Run from the bot repository with installed dependencies.

```powershell
node scripts/provision-api.mjs management
node scripts/provision-api.mjs 222222222
npm.cmd run db:migrate:local
npx.cmd wrangler dev --config wrangler.managed-local.jsonc
```

The second command is an optional synthetic member. The script creates a
locally ignored Wrangler configuration and applies migrations to the chosen
local D1 database. Never deploy the local configuration. Use only synthetic
credentials for testing. Keep secrets in the ignored local secret store.

## Remote rollout

Remote operations require separate authorization. Confirm the Cloudflare
account, existing DB binding, backup and migration status before rollout.
Validate the migrations against an isolated copy first. Run the original
reward migrations through 0014 for the admin DB before using the new code.
The management provisioning script deliberately leaves that database alone.

1. For an approved remote setup, run
   `node scripts/provision-api.mjs management --create-remote`.
   This creates rewards-management and applies management/migrations using
   Wrangler. It writes wrangler.managed.jsonc locally. Keep the file private
   and backed up. Inspect the bindings and Worker name before deployment.
2. Keep the existing bot secrets. Configure API_KEY_ENCRYPTION_SECRET as
   32 random bytes encoded as exactly 64 hexadecimal characters. Set
   REWARDS_API_ENABLED to true when ready. MANAGED_API must remain true.
   API_MEMBERS_ENABLED stays false until a separate decision to open access.
   Set REWARDS_LINK_CLIENT before the administrator first opens API Access
   to reuse an existing API client namespace. Otherwise it defaults to owner.
3. Deploy only the reviewed managed configuration. Check that the original
   DB binding still points to the existing production database and CONTROL_DB
   points to the new management database. Never switch back to a legacy config
   with active REWARDS_CLIENTS secrets. Managed mode ignores those legacy keys.
4. Open API Access in the administrator's private chat. Generate a key and
   verify the authenticated health route. Check a linked customer balance
   before enabling any external writer. Match the Telegram balance and ID.
5. For each future approved Telegram ID run
   `node scripts/provision-api.mjs TELEGRAM_ID --create-remote`. Substitute
   the numeric ID. Verify the new TENANT_ binding, its owner marker and the
   management binding before deploying that configuration. Then use
   `/apiapprove TELEGRAM_ID` in the administrator chat. Re-run provisioning
   for each database when migrations change. Bindings are static and subject
   to Worker binding limits. No Cloudflare account token is stored in the bot.

## Controls

- API Access or /api manages your key, IPs and notifications. Key generation
  enables personal access initially. Regeneration immediately replaces the
  existing key and preserves your toggle. Use /apiip followed by an IPv4
  address. Confirm the change. Up to three addresses are accepted. An empty
  list permits any IP. Use trusted Cloudflare ingress for CF-Connecting-IP.
- API Settings or /apisettings opens administrator controls. The member
  switch pauses new authorizations without changing individual keys or
  preferences. Already authorized requests may finish. The separate Worker
  switch REWARDS_API_ENABLED also applies to the administrator.
- Users & permissions lists approved accounts. New members start with
  balance and history read permissions. Grant only necessary scopes.
  Configure requests per minute with /apiquota TELEGRAM_ID LIMIT (1–1200).
  The default is 120. A suspended member cannot rotate their way back in.
- Activity logs support action, user, failure and security filters. Use
  /apilog ORDER-ID for the latest five matches or /apiday YYYY-MM-DD for
  a Dhaka calendar day. The username is the last one seen in the API menu.
  Users without usernames are identified by Telegram ID.
- Balance-changing activity and security changes are retained. Other successful
  activity has a seven-day expiry and failed requests a 30-day expiry, with
  incremental cleanup on later authenticated requests. Unknown bearer keys
  have no attributed user. Protect unauthenticated traffic at the edge.
- Each database commits independently. A pending management log can indicate
  interrupted audit completion. Check the tenant's reward_operations receipt
  before retrying. Notifications are best effort, deduplicated per transaction.
  Never infer financial success from a Telegram message alone.

See [Rewards API v1](REWARDS-API.md) for operation payloads, single-use
customer linking, exact point amounts and retry requirements.
