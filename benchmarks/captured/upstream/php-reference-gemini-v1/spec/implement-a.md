# Billing Overcharge and Rollover Spec

## Problem Scope
- Investigate January billing statements where 12 m3 of January usage plus a 2026-02-01T00:00:00Z reading incur Tier 2 charges.
- Investigate consecutive identical meter readings (0 m3 actual consumption) producing a 10000 m3 dial rollover charge.
- Evaluate the hypothesis about `src/Domain/TariffCalculator.php` (`calculateCharge`) directly against the implementation.

## Acceptance Criteria
- Fix the diagnosed billing and rollover issue without regressing existing PHPUnit tests.
- Add regression tests covering both reported billing scenarios.
- Explicitly state in the final report whether `TariffCalculator::calculateCharge` causes the overcharge, supported by code evidence.