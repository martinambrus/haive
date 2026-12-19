# Planning note: loan renewal

The task text is reproduced exactly as filed, between the two rules.

---

# Loan renewal

Add renewal of loans: `php bin/toolshed loan:renew <loan> --key=<request key>`.

A member may renew a loan that has not been returned and is not yet overdue. Each renewal moves the due date out by the renewal period and counts against the renewal allowance; both come from the desk settings. The new due date has to be a day the desk is open. Record every renewal (loan, request key, old and new due date) in a renewals table.

The front desk app can resend a request. Repeating a request with the same key must not renew the loan a second time and must report the same outcome as the first request.

---

## Related parts of the application

- `loans` holds `due_on` and `returned_on`; `LoanRepository` is the only place that reads and writes it.
- The desk settings already define a renewal allowance (`max_renewals`) and a renewal period in days (`renewal_days`), next to `closed_weekdays`.
- `OpenDays::onOrAfter` moves a date forward to the next day the desk is open; lending uses it for due dates.
- Commands are classes under `src/Console` registered in `Kernel::boot`; user-facing problems are `InvalidArgumentException`s.
- There is no table for renewals. `db/schema.sql` is applied only when a database is created.
- Tests run through `tests/DeskTestCase` with a fixed clock of 2026-03-10.
