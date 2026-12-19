# Data model and sample data

## Tables (db/schema.sql)

- `members`: `id`, `card_no` (unique), `name`, `tier` (`standard` or `supporter`).
- `tools`: `id`, `tag` (unique), `name`, `daily_rate`, `cap_cents`.
- `loans`: `id`, `member_id`, `tool_id`, `picked_on`, `due_on`, `returned_on` (null while the tool is out), `fee_cents`.

## Sample data (db/seed.sql)

Members:

- M-0101 Ada Okafor, standard
- M-0102 Bruno Silva, supporter
- M-0103 Chen Wei, standard

Tools (tag, name, rate per day, cap in cents):

- T-0001 Cordless drill, 0.50, 1500
- T-0002 Tile cutter, 0.75, 2400
- T-0003 Orbital sander, 0.29, 900
- T-0004 Hedge trimmer, 1.15, 3000
- T-0005 Pipe wrench set, 0.35, 800

Loans (id: member, tool, picked on, due on, returned on):

- 1: M-0101, T-0001, 2026-02-20, 2026-02-25, still out
- 2: M-0103, T-0003, 2026-02-24, 2026-03-03, still out
- 3: M-0102, T-0002, 2026-01-05, 2026-01-10, 2026-01-09
- 4: M-0101, T-0004, 2026-03-02, 2026-03-09, 2026-03-08
- 5: M-0103, T-0005, 2025-11-03, 2025-11-08, 2025-11-12

The sample data is loaded only when the database file is created. Lending or returning through the commands changes that file, so examples run in sequence see each other's effects.
