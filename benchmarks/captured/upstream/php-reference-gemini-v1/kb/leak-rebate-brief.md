# Idempotent Leak-Rebate Issuance

## Request Statement

Add leak-rebate issuance against an existing billing statement: expose an issue-rebate CLI subcommand, deduplicate retries by a unique request_key, follow existing storage and monetary conventions in this codebase, and keep account consumption audit records consistent when a rebate is issued.

## Scope Notes

This work item adds a leak-rebate capability tied to previously issued monthly billing statements in the municipal water ledger.

When decomposing this component into implementation tasks, ground each task in the repository's existing CLI dispatch, SQLite schema and repository layout, monetary conventions, account consumption audit behavior, and PHPUnit test suite.
