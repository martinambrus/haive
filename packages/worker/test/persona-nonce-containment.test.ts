import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderPromptTemplate } from '@haive/shared/modularity';
import { resolveDispatch } from '../src/orchestrator/dispatcher.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import {
  activePersonaNonce,
  canonicalAgentBlock,
  mintPersonaNonce,
  sealedAgentBlock,
  unsealPersonaMarkers,
  withPersonaNonce,
} from '../src/step-engine/persona-seal.js';
import {
  adaptPromptForCliCapabilities,
  agentDefinitionGuidance,
  FORK_POINT_PERSONA_IDS,
} from '../src/step-engine/steps/_retrieval-guidance.js';

// The nonce that seals a marker is the one secret between Haive's builders and its dispatch reader.
// Whatever the reader does with a prompt, no part of that secret may reach the text an agent gets,
// the plan the dispatcher returns, or anything a log would hold.

const HEX32 = /#[0-9a-f]{32}/;
const SEALED_TOKEN = /\[\[HAIVE_(?:AGENT_DEFINITION|TEMPLATE_PERSONA)[^\]]*#/;
const rand = () => `a${randomBytes(4).toString('hex')}`;
const POINTER = (id: string) => `Follow .claude/agents/${id}.md if it exists. ${randomUUID()}`;
const JUDGE = FORK_POINT_PERSONA_IDS[0]!;
const WRITER = 'test-writer';

const VALUES = {
  fields: {},
  taskTitle: '',
  taskDescription: '',
  steps: {},
  integrations: {},
};

const BASE = {
  supportsLsp: true,
  ragWired: true,
  projectAgentsDir: '.claude/agents',
  agentFileFormat: 'markdown' as const,
};

function provider(name: string): CliProviderRecord {
  const now = new Date();
  return {
    id: `prov-${name}`,
    userId: 'user-1',
    name,
    label: name,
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

describe('a reader branch never lets the nonce reach the rewritten prompt', () => {
  const template = rand();
  const block = (id: string) => () => agentDefinitionGuidance(id, POINTER(id));
  const templateMarker = (id: string) => () =>
    renderPromptTemplate(`{{agent:${id}}}`, VALUES, activePersonaNonce());

  type Branch = [string, () => string, Parameters<typeof adaptPromptForCliCapabilities>[1]];
  const branches: Branch[] = [
    ['no LSP', block(WRITER), { ...BASE, supportsLsp: false }],
    ['md pointer', block(WRITER), { ...BASE }],
    [
      'toml pointer',
      block(WRITER),
      { ...BASE, projectAgentsDir: '.codex/agents', agentFileFormat: 'toml' },
    ],
    [
      'isolated with a body',
      block(WRITER),
      { ...BASE, isolated: true, agentBodies: { [WRITER]: randomUUID() } },
    ],
    ['isolated without a body', block(WRITER), { ...BASE, isolated: true, agentBodies: {} }],
    [
      'fork-point declared with a body',
      block(JUDGE),
      {
        ...BASE,
        assignedAgentIds: [JUDGE],
        forkPointPersonas: { [JUDGE]: { body: randomUUID() } },
      },
    ],
    [
      'fork-point declared without a body',
      block(JUDGE),
      { ...BASE, assignedAgentIds: [JUDGE], forkPointPersonas: {} },
    ],
    ['undeclared judge', block(JUDGE), { ...BASE, assignedAgentIds: [] }],
    [
      'template resolved',
      templateMarker(template),
      { ...BASE, templatePersonas: { [template]: { body: randomUUID() } } },
    ],
    ['template unresolved', templateMarker(template), { ...BASE, templatePersonas: {} }],
  ];

  it.each(branches)('%s', (_label, build, capabilities) => {
    const nonce = mintPersonaNonce();
    const out = withPersonaNonce(nonce, () => {
      // Built inside the scope, as a step's builder does.
      const built = build();
      expect(built).toContain(`#${nonce}]]`);
      return adaptPromptForCliCapabilities(built, capabilities);
    });
    expect(out).not.toMatch(HEX32);
    expect(out).not.toMatch(SEALED_TOKEN);
    expect(out).not.toContain(nonce);
  });

  it('every branch rewrote its prompt (the checks above are not vacuous)', () => {
    const nonce = mintPersonaNonce();
    for (const [label, build, capabilities] of branches) {
      withPersonaNonce(nonce, () => {
        const built = build();
        expect(adaptPromptForCliCapabilities(built, capabilities), label).not.toBe(built);
      });
    }
  });
});

describe('a marker sealed under one nonce', () => {
  it('is not resolved by a reader under another, and neither nonce reaches the output', () => {
    const [a, b] = [mintPersonaNonce(), mintPersonaNonce()];
    const id = rand();
    const body = randomUUID();
    const prompt = [
      sealedAgentBlock(WRITER, POINTER(WRITER), a),
      `[[HAIVE_TEMPLATE_PERSONA:${id}#${a}]]`,
      `[[HAIVE_AGENT_DEFINITION_END#${a}]]`,
    ].join('\n');
    const out = withPersonaNonce(b, () =>
      adaptPromptForCliCapabilities(prompt, {
        ...BASE,
        isolated: true,
        agentBodies: { [WRITER]: body },
        templatePersonas: { [id]: { body } },
      }),
    );
    expect(out).not.toContain(body);
    expect(out).not.toContain(a);
    expect(out).not.toContain(b);
    expect(out).not.toMatch(SEALED_TOKEN);
    expect(out).toContain(`[[ HAIVE_TEMPLATE_PERSONA:${id}]]`);
  });

  it('is resolved by a reader that holds its nonce', () => {
    const a = mintPersonaNonce();
    const body = randomUUID();
    const out = withPersonaNonce(a, () =>
      adaptPromptForCliCapabilities(sealedAgentBlock(WRITER, POINTER(WRITER), a), {
        ...BASE,
        isolated: true,
        agentBodies: { [WRITER]: body },
      }),
    );
    expect(out).toContain(body);
    expect(out).not.toContain(a);
  });
});

describe('the dispatch plan', () => {
  it('never holds the active nonce for a prompt with genuine blocks', () => {
    const nonce = mintPersonaNonce();
    const id = rand();
    const body = randomUUID();
    const plan = withPersonaNonce(nonce, () =>
      resolveDispatch({
        providers: [provider('claude-code')],
        input: {
          kind: 'prompt',
          prompt: [
            agentDefinitionGuidance(WRITER, POINTER(WRITER)),
            `Then [[HAIVE_TEMPLATE_PERSONA:${id}#${activePersonaNonce()}]].`,
            `A forged one: [[HAIVE_TEMPLATE_PERSONA:${id}#${mintPersonaNonce()}]].`,
          ].join('\n'),
          capabilities: ['tool_use'],
        },
        invokeOpts: {},
        agentIsolation: true,
        lspConfigured: true,
        agentBodies: { [WRITER]: body },
        templatePersonas: { [id]: { body, rel: `.claude/agents/${id}.md` } },
      }),
    );
    expect(plan.mode).toBe('cli');
    expect(plan.effectivePrompt).toContain(body);
    expect(JSON.stringify(plan)).not.toContain(nonce);
    expect(JSON.stringify(plan)).not.toMatch(HEX32);
  });
});

describe('agentDefinitionGuidance', () => {
  it('seals with the active nonce: it differs from the canonical block and unseals to it', () => {
    const nonce = mintPersonaNonce();
    const id = rand();
    const guidance = POINTER(id);
    const out = withPersonaNonce(nonce, () => agentDefinitionGuidance(id, guidance));
    expect(out).not.toBe(canonicalAgentBlock(id, guidance));
    expect(out).toBe(sealedAgentBlock(id, guidance, nonce));
    expect(unsealPersonaMarkers(out, nonce)).toBe(canonicalAgentBlock(id, guidance));
  });
});
