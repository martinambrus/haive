import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import { STEP_ROLES } from '@haive/shared/step-outputs';
import { parseJsonLoose } from '../step-engine/steps/_fenced-json.js';
import { parseAgentJson } from '../step-engine/steps/workflow/_agent-json.js';
import { parseTriageOutput } from '../step-engine/steps/workflow/00-triage.js';
import { parsePeerReview } from '../step-engine/steps/workflow/08c-code-review.js';
import { parsePlanPatch } from '../step-engine/steps/plan/_plan-prompt.js';
import { IMPLEMENTATION_UNIT_STEP_ID } from './capabilities.js';
import { parseImplementationAnswer } from './implementation-answer.js';
import { ParserUnavailable } from './bench-commands.js';
import type { ReplayDeps, ReplayFixture } from './replay.js';

/**
 * Names the native parse behaviour in the replay identity (`builds.parser`). Bump it with any
 * change to what `parseNativeAnswer` returns; the pin test fails until both move together.
 */
export { NATIVE_PARSER_BUILD } from './native-parser-build.js';
import { NATIVE_PARSER_BUILD } from './native-parser-build.js';

/**
 * The native step parser is the acceptance test; the value handed to the strict grader is the
 * candidate object the model wrote (the native parsers drop fields such as `confidence`).
 * Text extraction is the step modules' own (`parseJsonLoose`, `parseAgentJson`): no second repairer.
 */
export function parseNativeAnswer(fixture: ReplayFixture, answer: string): unknown {
  switch (fixture.stepId) {
    case '00-triage': {
      // The step reads the first block (parseJsonLoose) and accepts it through parseTriageOutput.
      const candidate = parseJsonLoose(answer);
      return parseTriageOutput(candidate) ? candidate : null;
    }
    case '01-plan-build':
      return parseAgentJson(answer, (c) => (parsePlanPatch(c) ? c : null));
    case STEP_ROLES.codeReview:
      return parseAgentJson(answer, (c) => (parsePeerReview(c) ? c : null));
    case IMPLEMENTATION_UNIT_STEP_ID:
      return parseImplementationAnswer(answer);
    default:
      throw new ParserUnavailable();
  }
}

/** The parser port and its identity; the apply port stays unwired. */
export function nativeReplayDeps(): Partial<ReplayDeps> {
  return {
    parseAnswer: parseNativeAnswer,
    builds: { apply: null, parser: NATIVE_PARSER_BUILD, grader: GRADER_VERSION },
  };
}
