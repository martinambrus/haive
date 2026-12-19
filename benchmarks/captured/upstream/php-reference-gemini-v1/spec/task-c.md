# Leak-Rebate Issuance Spec

## Goal
- Support issuing leak rebates for existing statements via the `issue-rebate` CLI command.

## Requirements
- Require a valid existing billing statement before recording a rebate.
- Handle retried requests idempotently using a unique `request_key`.
- Align persistence, migrations, and currency handling with existing repository patterns.
- Ensure account audit history stays consistent after a rebate is recorded.

## Verification
- Verify normal issuance, duplicate `request_key` handling, and ledger audit output with PHPUnit tests.