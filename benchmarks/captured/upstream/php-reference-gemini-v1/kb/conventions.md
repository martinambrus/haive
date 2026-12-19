# Water Ledger Repository Conventions

## Overview

`civic/water-ledger` is a PHP 8.3 command-line application for recording municipal water meter readings and generating monthly billing statements backed by SQLite.

## Tooling and Namespaces

- Composer manages dependencies and PSR-4 autoloading: `WaterLedger\` maps to `src/` and `WaterLedger\Tests\` maps to `tests/`.
- Automated tests use PHPUnit 10.5 via `vendor/bin/phpunit`.
- Runtime interfaces follow `psr/clock` and `psr/log` where injected.

## Directory Layout

- `bin/`: executable CLI entrypoints.
- `src/Domain/`: domain value objects and billing calculation helpers.
- `src/Service/`: application service orchestration.
- `src/Storage/`: SQLite database gateway, schema migration, and repository classes.
- `src/Runtime/`: runtime settings loading and clock implementation.
- `tests/`: PHPUnit test suites.

## Coding Standards

- Start PHP files with `declare(strict_types=1);` and use strict parameter, property, and return types.
- Keep domain types immutable where practical (`readonly` properties or classes).
- Run `vendor/bin/phpunit` after code changes to verify existing workflows remain intact.
