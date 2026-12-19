# Spec: late fee matches the price list

## Goal
Returning a loan late charges the price-list amount.
Loan 2 (card M-0103, orbital sander T-0003) returned on 2026-03-09 prints a late fee of 0.87.

## Scope
The late fee calculation and the values it reads.
The command output format, the schema and the seed data stay as they are.

## Acceptance
- The repro above prints 0.87 on a fresh database.
- The hedge trimmer (T-0004, 1.15 a day) is charged consistently with its rate.
- Existing tests still pass.

## Verification
Add a test for the repro in tests/LoanReturnTest.php and run `vendor/bin/phpunit tests`.
