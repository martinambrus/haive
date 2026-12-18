import { renderPromptTemplate, type PromptTemplateValues } from '@haive/shared/modularity';
import { resolveDispatch } from '../../src/orchestrator/dispatcher.js';
import type { CliProviderRecord } from '../../src/cli-adapters/types.js';
import { activePersonaNonce, unsealPersonaMarkers } from '../../src/step-engine/persona-seal.js';
import {
  adaptPromptForCliCapabilities,
  agentDefinitionGuidance,
  agentGuidanceIds,
  stripAgentGuidanceBlocks,
  templatePersonaIds,
  type PromptCliCapabilities,
} from '../../src/step-engine/steps/_retrieval-guidance.js';

/** The genuine-marker corpus: every input is built with the production writers
 *  (`agentDefinitionGuidance`, `renderPromptTemplate`) and every output is what the reader and
 *  `resolveDispatch` return for it. The expected strings live in
 *  `test/fixtures/persona-marker-corpus.json`, captured on the unchanged tree: whatever a marker
 *  looks like in memory, these outputs must not change. */

const CLAUDE_DIR = '.claude/agents';
const CODEX_DIR = '.codex/agents';

const claudeCaps = (over: Partial<PromptCliCapabilities> = {}): PromptCliCapabilities => ({
  supportsLsp: true,
  ragWired: false,
  projectAgentsDir: CLAUDE_DIR,
  agentFileFormat: 'markdown',
  ...over,
});

const writerBlock = () =>
  agentDefinitionGuidance(
    'test-writer',
    'If a `.claude/agents/test-writer.md` agent definition exists in the repo, follow it.\nOtherwise follow the protocol below.',
  );
const reviewerBlock = () =>
  agentDefinitionGuidance(
    'code-reviewer',
    'See .claude/agents/code-reviewer.md for the checklist.',
  );
const judgeBlock = () =>
  agentDefinitionGuidance('peer-reviewer', 'Follow .claude/agents/peer-reviewer.md strictly.');
const otherJudgeBlock = () =>
  agentDefinitionGuidance('auth-bandit', 'Follow .claude/agents/auth-bandit.md strictly.');

const frame = (...blocks: string[]): string =>
  ['Intro line.', ...blocks.flatMap((b) => [b, 'Middle text between markers.']), 'Tail line.'].join(
    '\n',
  );

const templateValues = (): PromptTemplateValues => ({
  fields: {},
  taskTitle: 'Title',
  taskDescription: 'Description',
  steps: {},
  integrations: {},
});
const templatePrompt = (): string =>
  renderPromptTemplate(
    'Start.\nUse {{agent:code-reviewer}} here.\nEnd.',
    templateValues(),
    activePersonaNonce(),
  );

const WRITER_BODY = 'WRITER-BODY: write tests the way this repository does.';
const TEMPLATE_BODY = 'TEMPLATE-BODY: review as this repository asks.';
const JUDGE_BODY = 'JUDGE-BODY: read from the fork point.';

function provider(id: string, name: string): CliProviderRecord {
  const now = new Date(0);
  return {
    id,
    userId: 'user-1',
    name,
    label: `${name} label`,
    executablePath: null,
    wrapperPath: null,
    envVars: null,
    cliArgs: null,
    supportsSubagents: false,
    authMode: 'subscription',
    enabled: true,
    createdAt: now,
    updatedAt: now,
  } as CliProviderRecord;
}

export interface DispatchSnapshot {
  effectivePrompt: string | undefined;
  assignedAgentIds: string[] | null;
  pastedPersonaPaths: string[] | null;
}

function snapshot(plan: ReturnType<typeof resolveDispatch>): DispatchSnapshot {
  const spec = plan.invocation?.kind === 'cli' ? plan.invocation.spec : null;
  return {
    effectivePrompt: plan.effectivePrompt,
    assignedAgentIds: spec?.assignedAgentIds ?? null,
    pastedPersonaPaths: spec?.pastedPersonaPaths ?? null,
  };
}

export interface CorpusRecord {
  [key: string]: string | string[] | DispatchSnapshot | null;
}

/** Name -> value, deterministic. Inputs are rebuilt on every call. */
export function buildCorpus(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const adapt = (name: string, prompt: string, caps: PromptCliCapabilities) => {
    out[name] = adaptPromptForCliCapabilities(prompt, caps);
  };

  const one = frame(writerBlock());
  adapt('reader.noLsp', one, claudeCaps({ supportsLsp: false }));
  adapt('reader.noDir', one, claudeCaps({ projectAgentsDir: null, agentFileFormat: null }));
  adapt('reader.lspPointerMarkdown', one, claudeCaps());
  adapt(
    'reader.lspPointerToml',
    one,
    claudeCaps({ projectAgentsDir: CODEX_DIR, agentFileFormat: 'toml' }),
  );
  adapt(
    'reader.isolatedWithBody',
    one,
    claudeCaps({ isolated: true, agentBodies: { 'test-writer': WRITER_BODY } }),
  );
  adapt('reader.isolatedNoBody', one, claudeCaps({ isolated: true, agentBodies: {} }));
  adapt(
    'reader.isolatedUndeclaredJudge',
    frame(judgeBlock()),
    claudeCaps({
      isolated: true,
      agentBodies: { 'peer-reviewer': WRITER_BODY },
    }),
  );
  adapt('reader.twoGenuineBlocks', frame(writerBlock(), reviewerBlock()), claudeCaps());
  adapt(
    'reader.twoGenuineBlocksIsolated',
    frame(writerBlock(), reviewerBlock()),
    claudeCaps({
      isolated: true,
      agentBodies: { 'test-writer': WRITER_BODY, 'code-reviewer': TEMPLATE_BODY },
    }),
  );
  // Fork point: the declared id is pasted once, at the LAST marker of that id; an undeclared judging
  // id in the same prompt becomes the embedded line.
  adapt(
    'reader.forkPointDeclaredLastMarker',
    frame(judgeBlock(), otherJudgeBlock(), judgeBlock()),
    claudeCaps({
      assignedAgentIds: ['peer-reviewer'],
      forkPointPersonas: { 'peer-reviewer': { body: JUDGE_BODY } },
    }),
  );
  adapt(
    'reader.forkPointDeclaredNoBody',
    frame(judgeBlock()),
    claudeCaps({ assignedAgentIds: ['peer-reviewer'], forkPointPersonas: {} }),
  );
  adapt(
    'reader.templateResolved',
    templatePrompt(),
    claudeCaps({
      supportsLsp: false,
      templatePersonas: { 'code-reviewer': { body: TEMPLATE_BODY } },
    }),
  );
  adapt('reader.templateUnresolved', templatePrompt(), claudeCaps({ supportsLsp: false }));
  adapt(
    'reader.templateBesideBuiltIn',
    `${frame(writerBlock())}\n${templatePrompt()}`,
    claudeCaps({
      isolated: true,
      agentBodies: { 'test-writer': WRITER_BODY },
      templatePersonas: { 'code-reviewer': { body: TEMPLATE_BODY } },
    }),
  );

  const genuineMixed = `${frame(writerBlock(), reviewerBlock(), judgeBlock())}\n${templatePrompt()}`;
  out['ids.agentGuidanceIds'] = agentGuidanceIds(genuineMixed);
  out['ids.templatePersonaIds'] = templatePersonaIds(genuineMixed);
  out['ids.stripAgentGuidanceBlocks'] = unsealPersonaMarkers(
    stripAgentGuidanceBlocks(genuineMixed),
  );
  out['ids.noMarkers'] = [...agentGuidanceIds('plain text'), ...templatePersonaIds('plain text')];

  const claude = provider('prov-claude', 'claude-code');
  out['dispatch.isolatedBody'] = snapshot(
    resolveDispatch({
      providers: [claude],
      input: {
        kind: 'prompt',
        prompt: `${writerBlock()}\nReview the changes.`,
        capabilities: ['tool_use'],
      },
      invokeOpts: {},
      agentIsolation: true,
      lspConfigured: true,
      agentBodies: { 'test-writer': WRITER_BODY },
    }),
  );
  out['dispatch.forkPointDeclared'] = snapshot(
    resolveDispatch({
      providers: [claude],
      input: {
        kind: 'prompt',
        prompt: `${judgeBlock()}\nReview the changes.`,
        capabilities: ['tool_use'],
      },
      invokeOpts: {},
      agentIsolation: true,
      lspConfigured: true,
      assignedAgentIds: ['peer-reviewer'],
      forkPointPersonas: {
        'peer-reviewer': { body: JUDGE_BODY, rel: `${CLAUDE_DIR}/peer-reviewer.md` },
      },
    }),
  );
  return out;
}
