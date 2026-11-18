# Validation budget

This internal harness shares one $20 API allowance across both tools and every generation, review, repair, judge, failure and rerun. Product `maxCost` is unchanged. Admission stops at $18; the remaining $2 is contingency, not another pool. Usage-derived prices do not guarantee a final vendor invoice ceiling.

The production harness location is `tests/compat/state/validation/`, ignored by Git. `BudgetStore.initialize()` is an explicit first-use operation. Ordinary runs must reopen the same store with `read()`, never choose a fresh directory or identity. Initialization cannot replace existing, missing-partial, corrupt or ambiguous state. No real validation store is created by the fake tests.

`ledger.json` follows `SharedBudgetLedgerSchema` exactly. An immutable identity marker and separate immutable cell files preserve ledger identity, original ten-minute deadlines and request counts across process restarts. Each cell allows at most 20 entries, including judges and explicit retries. Renaming a cell with the same tool/provider/model cannot reset its allowance.

`reserveInvocation()` writes before dispatch. Known paid pricing, conservative input/output reservations, supported output bounds and disabled SDK retries are required. Settlements are idempotent by invocation ID; conflicting charges fail. Unknown charges retain at least the reservation and freeze further paid admission until reconciled. Subscription entries have zero incremental API dollars and still consume cell limits. Their paid judges use the same ledger and evaluated cell.

`invokeWithBudget()` supplies the original cell deadline through an AbortSignal, output bound and `maxRetries: 0`; the selected transport must honor those controls. Failed paid usage carriers retain known observed prices; absent paid usage stays unknown. Subscription/free paid-equivalent values remain usage metadata while their incremental API charge settles at zero, on success and failure. This wrapper cannot force an arbitrary uncooperative native program to stop. Live orchestration must use the bounded product transports.

Writes use the existing local-process coordinator, fsynced temporary files and atomic rename. Dead-owner recovery, process crashes and cooperating concurrent writers are tested on Linux. Corrupt or leftover pending writes remain evidence and block admission. NFS, hostile filesystem replacement and power-loss recovery are not certified.

No transport is enabled by this module. The initial live config refuses execution, including with an opt-in, until bounded live orchestration is implemented. Historical library live entrypoints are disabled before provider imports or environment-file loading.
