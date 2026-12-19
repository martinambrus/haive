# Spec: loan renewal

## Goal
`php bin/toolshed loan:renew <loan> --key=<request key>` renews a loan.

## Rules
- Only a loan that is not returned and not yet overdue can be renewed.
- Each renewal moves the due date out by the renewal period and uses up one of the allowed renewals; both values are desk settings.
- The new due date is a day the desk is open.

## Records
Every renewal is stored in a `renewals` table with the loan, the request key, the old due date and the new due date.

## Repeated requests
The front desk app can resend a request. The same key must not renew the loan twice and must report the same outcome as the first request.

## Verification
Tests under tests/ use `DeskTestCase`; run `vendor/bin/phpunit tests`.
