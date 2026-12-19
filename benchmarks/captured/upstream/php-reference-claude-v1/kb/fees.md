# Late fees

## Price list

The price list is the `tools` table: `daily_rate` is the price per late day in currency units and `cap_cents` is the most a single loan can be charged. Sample rates: orbital sander (T-0003) 0.29, hedge trimmer (T-0004) 1.15, cordless drill (T-0001) 0.50.

## Flow

1. `loan:return` calls `LoanService::takeBack`, which marks the loan returned and dispatches `loan.returned` in one transaction.
2. `config/listeners.php` registers `Toolshed\Pricing\Pricing@lateFee` for that event.
3. The handler works out the days between the due date and the return date, takes off the grace days from the desk settings, prices the remaining days from the tool's rate, applies the tool's cap, and gives supporter-tier members a 20 percent reduction (rounded down).
4. The result is stored in `loans.fee_cents`, and the command prints it with two decimals.

## Existing coverage

`tests/LoanReturnTest.php` covers a return inside the grace period, a plain daily-rate fee, and the supporter reduction. Extra loans in tests are inserted directly with SQL on the in-memory database.
