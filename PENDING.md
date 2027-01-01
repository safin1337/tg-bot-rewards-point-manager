# Telegram rewards bot work tracker

Review this file before work and deployment. Record progress per target.
Keep credentials, customer data and signed URLs out of this file.

## Open

| Task | Implementation | Tests | Deployment | Live verification | Next action |
| --- | --- | --- | --- | --- | --- |
| API purchase receipt | Implemented | 514 tests, typecheck, lint and both dry runs passed | Worker f9cdb2f5-5f2a-4fb5-aa81-25c89712cf81 live | 100% traffic, health 200, unauthenticated API 401 | Confirm Telegram delivery on the next genuine API purchase. |
| First purchase by email | Done | 512 tests, typecheck, lint and both dry runs passed | Worker c5aa70ef-0cc6-4b84-a1f4-4a04b1a38f8a live | 100% traffic, health 200, unauthenticated purchase 401 | Verify first credit on the next genuine purchase with a new email. |
| View API key on generation and regeneration | Implemented | 511 tests, typecheck, lint and dry-run build passed | Worker 364550c7-2080-4abe-8824-61b669ed9a94 live 2026-12-31 | 100% traffic, health 200 and unauthenticated API 401 | Check the button on the next intentional key generation. Keep the current key intact. |
| Telegram email identity and API lookup | Done | Local migration, 511 tests, typecheck, lint and dry-run build passed | D1 0014 and Worker live 2026-12-31 | Partial | Confirm email in Telegram and run a read-only email lookup. No existing keys at rollout. New admin registration includes customer:email. |
| Authenticated rewards API | Done | Synthetic D1 tests passed | Worker live | Partial | Public health returned 200. API health and email lookup rejected unauthenticated requests with 401. Verify authenticated health after private key generation |

## Deferred by design

Member access remains off. Individual provisioning passed locally. Provision a
remote member database only after the owner authorizes a specific member.

## Completed

| Task | Implementation | Tests | Deployment | Live verification |
| --- | --- | --- | --- | --- |
| API Access and API Settings | Done | Synthetic webhook tests passed | Worker live | Admin reported success and shared the private key generation confirmation |
| Email schema and Worker rollout | Done | Rehearsed on isolated backup | Worker 9ff8da0f-93f7-4b5e-8134-f7f75f9c7ce8 at 100% on 2026-12-31 | All 20 original data tables matched before and after migration. Integrity checks passed, zero foreign key violations and no unapplied migrations |
| /history after /redeem | Done | 506 tests passed | Telegram default commands registered 2026-12-29 | Two getMyCommands reads matched all nine names and descriptions in order. No default-language admin-chat or private-chat overrides |
| Pending-work tracker and AGENTS.md rules | Done | Reviewed open and completed rows | N/A, repository instructions | N/A |
| Management database and rewards migrations | Done | Isolated migration rehearsal passed | CONTROL_DB and DB migrations applied | Nine original tables matched the backup and foreign key checks passed |
