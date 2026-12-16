import type { PlanNodeSkeleton } from '@haive/shared/plan';
import type { PlanBuildDetect } from '../../src/step-engine/steps/plan/01-plan-build.js';

export function planOfferInput(mode: PlanBuildDetect['mode'], pdf: boolean, wave: number) {
  const nodes: PlanNodeSkeleton[] = [
    ['root', 'Ledger', null, '/root/'],
    ['focus', 'Inventory', 'root', '/root/focus/'],
    ['sibling', 'Accounts', 'root', '/root/sibling/'],
    ['child', 'Reservations', 'focus', '/root/focus/child/'],
  ].map(([id, title, parentId, path]) => ({
    id: id!,
    title: title!,
    parentId: parentId ?? null,
    path: path!,
    ordinal: 0,
    kind: 'component',
    status: 'todo',
    taskable: false,
    version: 2,
    createdBy: 'llm',
    sourceTaskId: null,
    lastReviewedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }));
  const live: PlanBuildDetect = {
    mode,
    repositoryId: 'repository',
    existingNodeCount: nodes.length,
    hasRoot: true,
    kbFiles: ['inventory.md'],
    brief: 'Bounded reservation planning',
    repoName: 'Parcel Ledger',
    hasPdfInputs: pdf,
  };
  return { live, formValues: { depthBudget: 3, breadthCap: 4 }, nodes, node: nodes[1]!, wave };
}

// Recorded from 14f4a0e75cc25b03ff725c08a080340830220a4a's pre-extraction inline
// slice.map expansion path (01-plan-build.ts), using its unchanged local helpers.
// SHA-256 covers canonical JSON of the WHOLE offer, including exact prompt bytes.
// Do not refresh from buildPlanExpansionOffer.
export const planOfferGolden = [
  {
    mode: 'from_repo',
    pdf: false,
    wave: 1,
    hash: '0085ace8e3fc2f01f751da02bdc83ac37db03891521712539182ff3c9b0f5674',
  },
  {
    mode: 'from_repo',
    pdf: false,
    wave: 3,
    hash: '3f7e5fb25de6b0555ff083562f525ca56bcf75c7dc1427978d4a69854dbac0fa',
  },
  {
    mode: 'from_repo',
    pdf: true,
    wave: 1,
    hash: '2c0d4937ddebbbda0acc8c459daedcd1eac5a5ad18bcc1c053eeea3e3e7ca12a',
  },
  {
    mode: 'from_repo',
    pdf: true,
    wave: 3,
    hash: 'ca67ab6c078c40f07447a1b451cbf48f92df67cd694c5f69c0cc7cf9bc2e9560',
  },
  {
    mode: 'greenfield',
    pdf: false,
    wave: 1,
    hash: 'b99ec8a420630dca1138212d4ec68280b8e27cd93ef248bb997c600cff66664f',
  },
  {
    mode: 'greenfield',
    pdf: false,
    wave: 3,
    hash: '2d232c2d999927ef7e83c5ccfa6ed6c6071ba2611e17fc330d8e56a2215a84e1',
  },
  {
    mode: 'greenfield',
    pdf: true,
    wave: 1,
    hash: '17c4826a19cbb7269f801a716310dff1d466c9a013cea8e6c62e3486f67f6921',
  },
  {
    mode: 'greenfield',
    pdf: true,
    wave: 3,
    hash: 'f4cdf02950e2ee4f70e00b35582baa26c111a7515017451a31f8780e723de7b2',
  },
] as const;
