import { describe, expect, it } from 'vitest';
import {
  FakeJudgePort,
  describeJudgeControllerConformance,
  type Harness,
} from './support/benchmark-judge-admission-fixture.js';

// A real runtime port is run through the same table by passing its own `makePort`: the table's
// expectations concern the controller's treatment of the evidence a port returns, so the real
// port's harness must produce the same fault for each scenario request. The fake below stands in.
describeJudgeControllerConformance(
  { describe, it, expect } as unknown as Harness,
  'judge controller conformance (fake port)',
  (built, scenario) => new FakeJudgePort(built, { scenario }),
);
