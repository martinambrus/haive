# Toolshed lending desk: overview

Command line application for the front desk of a tool library. PHP 8.3, Symfony Console 7, SQLite through PDO, PHPUnit 11 for tests.

## How a command runs

- `bin/toolshed` needs the Composer autoloader (`composer install`), opens `var/toolshed.sqlite`, and calls `Kernel::boot`.
- On first use `Db::open` finds no `members` table, then applies `db/schema.sql` and `db/seed.sql`. An existing database file is left as it is.
- `Kernel::boot($root, $pdo, ?Clock $clock)` builds the repositories, the services and the command list.
- Every command extends `BaseCommand`. It implements `handle()`; an `InvalidArgumentException` is printed as `Error: <message>` and the command exits with status 1.

## Source layout

- `src/Console`: one class per command.
- `src/Service/LoanService.php`: lending and taking a tool back. Writes go through `Db::transactional`.
- `src/Repo`: `LoanRepository`, `MemberRepository`, `ToolRepository`, all plain PDO.
- `src/Events` and `config/listeners.php`: the dispatcher calls the `Class@method` handlers registered for an event name. Returning a loan dispatches `loan.returned`.
- `src/Pricing`: the late fee handler and a rate helper.
- `src/OpenDays.php`: moves a date forward to a day the desk is open.
- `src/Settings.php`: desk settings such as grace days, loan length, closed weekdays and the renewal allowance and period.
- `src/Clock.php`: "today" at UTC midnight, or a fixed date.
- `src/Export/Archive.php`: the clean-up behind `maintenance:archive`.

## Conventions seen in the code

- Dates are `YYYY-MM-DD` text in the database and are handled as UTC.
- Closed weekdays are PHP weekday numbers (0 is Sunday).
- Fees are whole cents in `loans.fee_cents`; tool prices are decimal amounts per day in `tools.daily_rate`.
- All files start with `declare(strict_types=1)`.

## Tests

`tests/DeskTestCase` boots the kernel on an in-memory database with the seed data and a clock fixed at 2026-03-10. `run_($name, $input)` runs a command and returns a `CommandTester`. Run the suite with `vendor/bin/phpunit tests`.
