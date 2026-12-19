# Command reference

All commands are run from the repository root as `php bin/toolshed <command>`.

- `loan:create <card> <tag> [--on=YYYY-MM-DD] [--days=N]`: lends a tool to a member. Without `--on` the date is today; without `--days` the standard loan length applies, up to the maximum. Prints `Loan #<id>: <tool> borrowed by <member>, due <date>`.
- `loan:return <loan> [--on=YYYY-MM-DD]`: takes a tool back and works out the late fee. Prints `Loan #<id> returned, late fee <amount>`.
- `report:overdue [--as-of=YYYY-MM-DD]`: lists loans not yet returned whose due date is before the given date (default today), one line each: `#<id> <tool> - <member> (due <date>)`.
- `maintenance:archive [--older-than=DAYS]`: clean-up of old returned loans. The cutoff is that many days before today (default 90). Prints how many loans it handled.

An unknown card, tag or loan number, or returning a loan twice, prints `Error: <message>` and exits with status 1.

Dates given with `--on` and `--as-of` use the `YYYY-MM-DD` form. `loan:create`, `loan:return` and `maintenance:archive` change the database; `report:overdue` only reads it.
