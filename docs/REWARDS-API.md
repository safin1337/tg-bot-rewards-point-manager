# Rewards API v1

The Worker exposes a server-to-server API under `/api/v1`. The Telegram webhook
retains its existing authentication and administrator restriction. Both channels
use the same D1 customer balance and configured earning and rounding policies.

## Telegram-managed access

Use [API management](API-MANAGEMENT.md) for the personal key dashboard,
member databases, operational logs and administrator controls. In this mode
only managed keys work. The administrator uses the existing DB binding.

## Legacy configuration without a management binding

Apply migrations through 0014 to an isolated staging database first. Back up
before migrations 0012 and 0014, which rebuild the customer table and its dependent
tables. Check foreign keys and compare row
counts and balances before enabling writes.

Keep `REWARDS_API_ENABLED` off until the Worker has a `REWARDS_CLIENTS` secret.
Only the literal string `true` enables the API. Use distinct staging and
production databases and tokens. Generate an independent random 32-byte token
encoded as hex per credential. The secret is a JSON object keyed by the lowercase
SHA-256 hex digest of the exact bearer token text. Example structure:

```json
{
  "<website token digest>": {
    "client": "soulshopbd",
    "scopes": ["customer:email", "customer:link", "balance:read", "history:read", "purchase:write", "purchase:reverse"]
  }
}
```

Rotate by adding a new digest with the same client and scopes,
changing the calling server token, then removing the old digest. Removing a
client's last credential blocks new requests. Each client shares a 120-request
per minute budget across its credentials. Protect the deployed hostname against
unauthenticated traffic at the edge.

On the website API server set `REWARDS_API_URL` to the HTTPS base ending in
`/api/v1` without a trailing slash, and `REWARDS_API_TOKEN` to the website
token. Both are server-only. Leave them unset to disable the integration.
No live token or Worker hostname is included in this repository.

## Requests

Send `Authorization: Bearer <token>` on all requests. POST bodies are JSON
with a 4096-byte limit. Include a stable `Idempotency-Key` on every write.
Use external identifiers up to 128 ASCII characters, starting
with a letter, digit, hyphen or underscore. Dots and colons are also allowed
after the first character. Use the website's authenticated customer UUID as
`customer_id`. The server must derive identity from the authenticated session.

| Route | Scope | Input |
| --- | --- | --- |
| GET /health | authenticated | none |
| POST /customers/balance | balance:read + customer:email | email |
| POST /customers/history | history:read + customer:email | email, optional query parameters limit, before, type |
| POST /customers/link | customer:link | customer_id, code |
| GET /customers/{customer_id}/balance | balance:read | none |
| GET /customers/{customer_id}/history | history:read | limit 1–50, before, type |
| POST /purchases | purchase:write | customer_id, order_id, positive integer amount_bdt |
| POST /purchases/reverse | purchase:reverse | customer_id, order_id of the original purchase |
| POST /redemptions | redeem:write | customer_id, order_id, points string |
| POST /redemptions/reserve | redeem:write | customer_id, order_id, points string |
| POST /redemptions/confirm | redeem:write | customer_id, order_id |
| POST /redemptions/release | redeem:write | customer_id, order_id |
| GET /transactions/{transaction_id} | transaction:read | receipt UUID from a successful write |

## Using a verified email

In Telegram, select the existing record in /managecustomer, choose Add Email,
verify ownership and confirm. Use Add New Customer only for a new account.
Only Telegram can create standalone customers, edit identifiers or issue linking codes.
The former POST /customers/create and POST /customers/link-code routes now
return 403 telegram_only. Existing account links continue to work.

For purchases, reversals and all redemption operations, replace customer_id
with email in the JSON body. Send exactly one identifier. The key needs
customer:email and the usual action permission. For example, POST /purchases
with a stable Idempotency-Key and the following JSON.

~~~json
{"email":"buyer@example.com","order_id":"order-456","amount_bdt":1500}
~~~

POST /customers/balance and POST /customers/history accept
{"email":"buyer@example.com"} without an idempotency key. Keep email out
of URLs. The server must use the signed-in customer's verified address.
This permission allows lookup of any non-test email in the key owner's
database. No website link is created. Matching ignores case and surrounding
spaces, preserving dots and plus tags. For a new email, POST /purchases creates an email-only customer and credits the first purchase atomically. Retries with the same key and payload return the original receipt. Other email operations return 404 customer_not_found for unknown addresses. Complete or release active redemption reservations before changing the email. An email change takes effect
on the next lookup. Use a stable linked ID for long-lived integrations.

## Linking existing Telegram customers

In the administrator's private chat, open `/managecustomer`, select the existing
record, check the customer ID and integration name, and choose **Generate
Linking Code**. The bot selects the only configured client with
`customer:link` permission. If there are several, set `REWARDS_LINK_CLIENT`
to the intended client name. The API must be enabled. Test customers cannot link.

Verify ownership independently and deliver the code privately through the
customer's existing contact channel. Anyone with this code who can sign in to
the intended integration can claim it first. It expires in ten minutes and
replaces the previous code for that client and customer. No public identifier
lookup is required. The integration backend submits `POST /customers/link`
with its authenticated account ID and the code, for example
`{"customer_id":"account-123","code":"<single-use code>"}`.

The response includes `rewards_customer_id` (the original numeric Telegram
rewards record ID) alongside `customer_id` (the external account ID).
Use the external ID for later API requests. The balance endpoint also returns
`rewards_customer_id`. Never use knowledge of a numeric ID as proof of ownership.

A website account can link only once. Linked
customers are excluded from Telegram merges, splits and test-account changes
to protect account ownership. No self-service reassignment is supported.

Example purchase payload:

```json
{"customer_id":"customer-123","order_id":"order-456","amount_bdt":1500}
```

Point values are decimal strings with up to four fractional digits. Money
values are whole BDT. Read `redeemable_bdt` for spendable whole taka.
`reward_value_bdt` is the rounded estimate on the entire balance.
The history endpoint accepts ALL, EARNED, PURCHASE, MANUAL_ADD, REDEEM or
REVERSAL. Pass `next_before` as `before` for the next page. A null cursor
ends the list. History includes the available Telegram transactions at migration
and subsequent activity. Previously pruned transactions cannot be recovered.
The Telegram replay tables, history view and transaction CSV retain their
existing bounded role. The CSV covers Telegram transactions only. The journal
and operation receipts grow over time. Monitor D1 storage.

## Reliability and checkout

Retry timeouts, 429 and 5xx with backoff and the exact original key and body.
A successful replay returns the original receipt, including the original
balance or hold expiry. Read current balance separately. A 409 requires
review, including key reuse with different data, duplicate order, expired
reservation or insufficient funds. Each order can earn once per client.
A full reversal deducts the original award and fails if points are unavailable.

Redemptions must convert to whole BDT. Use direct redemption only for immediate
settlement. For a checkout, reserve first, then confirm or release using a
different request key for each action. Unconfirmed holds expire after 15
minutes. Confirming an expired hold fails. Releasing a hold frees the points.
Never treat an old reservation receipt as proof of payment or confirmation.
Use a separate policy for late payment verification before enabling checkout
discounts in a consuming application. The caller decides when a purchase is
eligible and supplies a stable order reference and positive whole-BDT amount.
Automatic retries must reuse the same operation key and request body.
