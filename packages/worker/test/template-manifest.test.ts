import { describe, expect, it, beforeEach } from 'vitest';
import { StepRegistry } from '../src/step-engine/registry.js';
import { registerOnboardingUpgradeSteps } from '../src/step-engine/steps/onboarding-upgrade/index.js';
import { CLI_PROVIDER_LIST, computeSetHash, hashRenderings } from '@haive/shared';
import {
  expandManifestFor,
  getTemplateManifest,
  REFERENCE_CONTEXT,
  resetTemplateManifestCache,
  type TemplateRenderContext,
} from '../src/step-engine/template-manifest.js';

describe('template manifest', () => {
  it('C7 keeps the informational agent report outside artifacts and upgrade run lists', () => {
    const registry = new StepRegistry();
    registerOnboardingUpgradeSteps(registry);
    expect(
      registry.listByWorkflow('onboarding_upgrade').map((s) => [s.metadata.id, s.metadata.index]),
    ).toEqual([
      ['00-bundle-resync', 0],
      ['01-upgrade-plan', 1],
      ['02-upgrade-apply', 2],
      ['03-upgrade-commit', 3],
      ['04-upgrade-rollback', 4],
      ['05-upgrade-rollback-commit', 5],
    ]);
    expect(
      getTemplateManifest().items.some((item) => item.id.includes('agent-config-report')),
    ).toBe(false);
    expect(
      expandManifestFor(REFERENCE_CONTEXT).some((item) =>
        item.diskPath.includes('agent-config-report'),
      ),
    ).toBe(false);
  });

  beforeEach(() => {
    resetTemplateManifestCache();
  });

  it('produces the same set hash across independent builds', () => {
    const a = getTemplateManifest();
    resetTemplateManifestCache();
    const b = getTemplateManifest();
    expect(a.setHash).toBe(b.setHash);
    expect(a.items.length).toBe(b.items.length);
  });

  it('produces the same per-item content hashes across independent builds', () => {
    const a = getTemplateManifest();
    resetTemplateManifestCache();
    const b = getTemplateManifest();
    const aById = new Map(a.items.map((i) => [i.id, i]));
    for (const itemB of b.items) {
      const itemA = aById.get(itemB.id);
      expect(itemA, `missing ${itemB.id} in manifest a`).toBeDefined();
      expect(itemB.contentHash).toBe(itemA!.contentHash);
      expect(itemB.schemaVersion).toBe(itemA!.schemaVersion);
      expect(itemB.kind).toBe(itemA!.kind);
    }
  });

  it('recomputes setHash via computeSetHash consistently with the manifest hash', () => {
    const manifest = getTemplateManifest();
    const recomputed = computeSetHash(
      manifest.items.map((i) => ({
        id: i.id,
        schemaVersion: i.schemaVersion,
        contentHash: i.contentHash,
      })),
    );
    expect(recomputed).toBe(manifest.setHash);
  });

  it('emits at least one baseline agent, a command, and workflow-config', () => {
    const manifest = getTemplateManifest();
    const ids = new Set(manifest.items.map((i) => i.id));
    expect(ids.has('workflow-config')).toBe(true);
    expect(ids.has('agents-index')).toBe(true);
    // code-reviewer is part of BASELINE_AGENT_SPECS — if renamed, update here.
    expect(ids.has('agent.code-reviewer')).toBe(true);
  });

  it('expandManifestFor(reference) is deterministic and populates content hashes', () => {
    const r1 = expandManifestFor(REFERENCE_CONTEXT);
    const r2 = expandManifestFor(REFERENCE_CONTEXT);
    expect(r1.length).toBe(r2.length);
    const byPathA = new Map(r1.map((r) => [r.diskPath, r]));
    for (const b of r2) {
      const a = byPathA.get(b.diskPath);
      expect(a, `missing diskPath ${b.diskPath}`).toBeDefined();
      expect(b.writtenHash).toBe(a!.writtenHash);
      expect(b.templateContentHash).toBe(a!.templateContentHash);
    }
  });

  it('expansion is gated by context: local PHP LSP plugin files emit for php and php-extended', () => {
    const pluginPaths = (rs: ReturnType<typeof expandManifestFor>) =>
      rs.filter((r) => r.templateKind === 'plugin-file').map((r) => r.diskPath);
    // No PHP LSP selected -> no local plugin files.
    expect(pluginPaths(expandManifestFor(REFERENCE_CONTEXT)).length).toBe(0);
    // Both plain php and php-extended emit the local drupal-php-lsp plugin
    // (the marketplace has no intelephense plugin, so all PHP LSP is local).
    for (const lang of ['php', 'php-extended']) {
      const withLsp = expandManifestFor({ ...REFERENCE_CONTEXT, lspLanguages: [lang] });
      expect(pluginPaths(withLsp).length, `${lang} should emit plugin files`).toBeGreaterThan(0);
    }
  });

  it('agent renderings carry the LSP cold-start guidance only for an LSP-capable target', () => {
    const phrases = [
      'one at a time',
      'cursor on the symbol itself',
      '"server is starting"',
      'wait a few seconds and retry',
    ];
    const agents = (ctx: TemplateRenderContext) =>
      expandManifestFor(ctx).filter((r) => r.templateKind === 'agent');
    const lsp = agents(REFERENCE_CONTEXT);
    expect(lsp.length).toBeGreaterThan(0);
    for (const r of lsp) for (const phrase of phrases) expect(r.content).toContain(phrase);
    const plain = agents({
      ...REFERENCE_CONTEXT,
      agentTargets: [{ dir: '.codex/agents', format: 'toml', supportsLsp: false }],
    });
    expect(plain.length).toBeGreaterThan(0);
    for (const r of plain) for (const phrase of phrases) expect(r.content).not.toContain(phrase);
  });

  it('agent targets fan-out: multiple target dirs produce one rendering per target', () => {
    const singleTarget: TemplateRenderContext = {
      ...REFERENCE_CONTEXT,
      acceptedAgentIds: ['code-reviewer'],
      agentTargets: [{ dir: '.claude/agents', format: 'markdown' }],
    };
    const multiTarget: TemplateRenderContext = {
      ...REFERENCE_CONTEXT,
      acceptedAgentIds: ['code-reviewer'],
      agentTargets: [
        { dir: '.claude/agents', format: 'markdown' },
        { dir: '.codex/agents', format: 'toml' },
        { dir: '.gemini/agents', format: 'markdown' },
      ],
    };
    const singleAgent = expandManifestFor(singleTarget).filter(
      (r) => r.templateId === 'agent.code-reviewer',
    );
    const multiAgent = expandManifestFor(multiTarget).filter(
      (r) => r.templateId === 'agent.code-reviewer',
    );
    expect(singleAgent.length).toBe(1);
    expect(multiAgent.length).toBe(3);
    // Fan-out across targets must not change the template-content hash.
    const hashes = new Set(multiAgent.map((r) => r.templateContentHash));
    expect(hashes.size).toBe(1);
    const byPath = new Map(multiAgent.map((rendering) => [rendering.diskPath, rendering.content]));
    expect(byPath.get('.claude/agents/code-reviewer.md')).toContain('LSP');
    expect(byPath.get('.codex/agents/code-reviewer.toml')).not.toContain('LSP');
    expect(byPath.get('.gemini/agents/code-reviewer.md')).not.toContain('LSP');
  });

  it('gates agents by acceptedAgentIds: never-accepted baseline/framework agents do not expand', () => {
    const ctx: TemplateRenderContext = {
      ...REFERENCE_CONTEXT,
      acceptedAgentIds: ['code-reviewer'],
      agentTargets: [{ dir: '.claude/agents', format: 'markdown' }],
    };
    const agentIds = new Set(
      expandManifestFor(ctx)
        .filter((r) => r.templateKind === 'agent')
        .map((r) => r.templateId),
    );
    expect(agentIds.has('agent.code-reviewer')).toBe(true);
    // framework agents must never expand into a repo that did not accept them
    expect(agentIds.has('agent.django-model-dev')).toBe(false);
    expect(agentIds.has('agent.node-package-dev')).toBe(false);
    // a non-accepted baseline is gated out too
    expect(agentIds.has('agent.test-writer')).toBe(false);
    expect(agentIds.size).toBe(1);
  });

  it('empty acceptedAgentIds falls back to all agents (legacy/snapshotless safety)', () => {
    const ctx: TemplateRenderContext = {
      ...REFERENCE_CONTEXT,
      acceptedAgentIds: [],
      agentTargets: [{ dir: '.claude/agents', format: 'markdown' }],
    };
    const agentIds = new Set(
      expandManifestFor(ctx)
        .filter((r) => r.templateKind === 'agent')
        .map((r) => r.templateId),
    );
    expect(agentIds.has('agent.code-reviewer')).toBe(true);
    expect(agentIds.has('agent.django-model-dev')).toBe(true);
    expect(agentIds.size).toBeGreaterThan(1);
  });

  // A hash of nothing never changes, so no change to such an item's body could reach the banner.
  it('hashes a body for every item but the per-repository agents index', () => {
    const empty = hashRenderings([]);
    const hollow = getTemplateManifest()
      .items.filter((i) => i.contentHash === empty)
      .map((i) => i.id);
    expect(hollow).toEqual(['agents-index']);
  });

  it('gives every item its own id', () => {
    const ids = getTemplateManifest().items.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never renders one disk path from two items, whatever the context selects', () => {
    const manifest = getTemplateManifest();
    const ctx: TemplateRenderContext = {
      ...REFERENCE_CONTEXT,
      acceptedAgentIds: manifest.items
        .filter((i) => i.kind === 'agent')
        .map((i) => i.id.slice('agent.'.length)),
      agentTargets: [
        { dir: '.claude/agents', format: 'markdown', supportsLsp: true },
        { dir: '.codex/agents', format: 'toml', supportsLsp: false },
      ],
      lspLanguages: ['php-extended'],
      rtkEnabled: true,
      enabledCliProviders: CLI_PROVIDER_LIST.map((p) => ({
        name: p.name,
        rulesFile: p.rulesFile,
        rulesFileMode: p.rulesFileMode,
      })),
    };
    const byPath = new Map<string, string>();
    const clashes: string[] = [];
    for (const r of expandManifestFor(ctx, manifest)) {
      const other = byPath.get(r.diskPath);
      if (other !== undefined && other !== r.templateId) {
        clashes.push(`${r.diskPath}: ${other}, ${r.templateId}`);
      }
      byPath.set(r.diskPath, r.templateId);
    }
    expect(clashes).toEqual([]);
    expect(byPath.size).toBeGreaterThan(10);
  });

  it('applies-gate is decoupled from hashing: gated-out agents keep populated, distinct content hashes', () => {
    const manifest = getTemplateManifest();
    const agentItems = manifest.items.filter((i) => i.kind === 'agent');
    // django is gated out of a non-django expansion but must still be a hashed
    // manifest item (the gate lives outside render()).
    const django = agentItems.find((i) => i.id === 'agent.django-model-dev');
    expect(django, 'agent.django-model-dev should remain a manifest item').toBeDefined();
    expect(django!.contentHash.length).toBeGreaterThan(0);
    const reviewer = agentItems.find((i) => i.id === 'agent.code-reviewer');
    // distinct bodies => distinct hashes; the gate did not blank them out
    expect(reviewer!.contentHash).not.toBe(django!.contentHash);
  });
});
