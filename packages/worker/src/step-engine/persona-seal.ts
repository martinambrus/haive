import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { PERSONA_ID_PATTERN_SOURCE, PERSONA_NONCE_PATTERN_SOURCE } from '@haive/shared/modularity';

/**
 * Haive's own persona markers carry a random nonce, and the dispatch reader trusts ONLY markers that
 * carry the active one (docs/architecture/prompt-containment.md). A marker is recognised by syntax
 * alone in text the change influenced (repo files, agent output), so syntax cannot be the trust
 * boundary; a value forged text cannot know can be.
 *
 * Two forms of a marker exist and must not be confused:
 *  - SEALED, `[[HAIVE_AGENT_DEFINITION:<id>#<nonce>]]` ... `[[HAIVE_AGENT_DEFINITION_END#<nonce>]]` and
 *    `[[HAIVE_TEMPLATE_PERSONA:<id>#<nonce>]]`: what a prompt builder emits, in memory, from the moment
 *    it is built until the dispatcher rewrites it. The nonce lives for one step advance and never
 *    reaches an agent, a stored prompt, a log or a benchmark artifact.
 *  - CANONICAL, the same text without `#<nonce>` (today's syntax): the form at rest. A stored prompt,
 *    a frozen fixture and its hash use it, so a process restart or a rebuild in another process
 *    changes nothing they hold. Canonical text is NOT trusted by the reader; `sealPersonaMarkers`
 *    turns it back into sealed text and is only for a prompt Haive stored itself.
 *
 * Builders and readers get the nonce from `activePersonaNonce()`: the step advance's own value inside
 * `withPersonaNonce`, else a random value minted when the process started. Both sides read the same
 * accessor, so a prompt built and dispatched in one async context always agrees with itself.
 */
const NONCE_SOURCE = PERSONA_NONCE_PATTERN_SOURCE;
const NONCE = new RegExp(`^${NONCE_SOURCE}$`);
const ID = PERSONA_ID_PATTERN_SOURCE;

const scope = new AsyncLocalStorage<string>();

/** A fresh nonce: 128 random bits as 32 lowercase hex characters. */
export function mintPersonaNonce(): string {
  return randomBytes(16).toString('hex');
}

const PROCESS_NONCE = mintPersonaNonce();

function checked(nonce: string): string {
  // Interpolated into a RegExp below, so anything but the minted shape is refused outright.
  if (!NONCE.test(nonce)) throw new Error('a persona nonce is 32 lowercase hex characters');
  return nonce;
}

/** The nonce builders seal with and readers trust here and now. */
export function activePersonaNonce(): string {
  return scope.getStore() ?? PROCESS_NONCE;
}

/** Run `run` (and everything it awaits) with `nonce` as the active nonce. */
export function withPersonaNonce<T>(nonce: string, run: () => T): T {
  return scope.run(checked(nonce), run);
}

export const canonicalAgentBlock = (id: string, guidance: string): string =>
  `[[HAIVE_AGENT_DEFINITION:${id}]]\n${guidance}\n[[HAIVE_AGENT_DEFINITION_END]]`;

export const canonicalTemplateMarker = (id: string): string => `[[HAIVE_TEMPLATE_PERSONA:${id}]]`;

export function sealedAgentBlock(
  id: string,
  guidance: string,
  nonce: string = activePersonaNonce(),
): string {
  checked(nonce);
  return `[[HAIVE_AGENT_DEFINITION:${id}#${nonce}]]\n${guidance}\n[[HAIVE_AGENT_DEFINITION_END#${nonce}]]`;
}

const agentBlockSource = (nonce: string): string =>
  `\\[\\[HAIVE_AGENT_DEFINITION:(${ID})#${checked(nonce)}\\]\\]\\n([\\s\\S]*?)\\n\\[\\[HAIVE_AGENT_DEFINITION_END#${nonce}\\]\\]`;
const templateSource = (nonce: string): string =>
  `\\[\\[HAIVE_TEMPLATE_PERSONA:(${ID})#${checked(nonce)}\\]\\]`;
/** A sealed-SHAPED token carrying any nonce: one the reader does not trust, to be defanged. Group 1 names it. */
const FOREIGN_SEALED_SOURCE = `\\[\\[(HAIVE_AGENT_DEFINITION:${ID}|HAIVE_AGENT_DEFINITION_END|HAIVE_TEMPLATE_PERSONA:${ID})#${NONCE_SOURCE}\\]\\]`;
/** The opening of any marker syntax at all, canonical or not (a lookahead: nothing but `[[` is consumed). */
const ANY_MARKER_OPEN_SOURCE =
  '\\[\\[(?=HAIVE_(?:AGENT_DEFINITION|TEMPLATE_PERSONA|PASTED_PERSONA))';
const ANY_MARKER_OPEN = new RegExp(ANY_MARKER_OPEN_SOURCE, 'g');

/** A genuine built-in block: groups 1 id, 2 guidance. Only the given nonce matches. */
export const agentBlockPattern = (nonce: string = activePersonaNonce()): RegExp =>
  new RegExp(agentBlockSource(nonce), 'g');

/** A genuine template marker: group 1 id. Only the given nonce matches. */
export const templateMarkerPattern = (nonce: string = activePersonaNonce()): RegExp =>
  new RegExp(templateSource(nonce), 'g');

/** What the dispatch reader walks in ONE pass, so neither kind's output is scanned for the other.
 *  Groups: 1-2 a genuine built-in block (id, guidance), 3 a genuine template marker (id), 4 a
 *  sealed-shaped token of another nonce (its marker name). Canonical text matches none of them. */
export const personaReadPattern = (nonce: string = activePersonaNonce()): RegExp =>
  new RegExp(`${agentBlockSource(nonce)}|${templateSource(nonce)}|${FOREIGN_SEALED_SOURCE}`, 'g');

/** A token of marker syntax with its nonce removed and its `[[` broken by one space, so it reads as
 *  quoted text to every reader and shows no nonce. */
export function defangPersonaMarker(token: string): string {
  return token.replace(new RegExp(`#${NONCE_SOURCE}(?=\\]\\]$)`), '').replace('[[', '[[ ');
}

/** Sealed text to its at-rest form. The nonce's own markers become canonical; every other piece of
 *  marker syntax (a forged block, a stale nonce, a pasted-persona opening, even one inside a genuine
 *  block's guidance) is broken by one space. What survives as canonical is therefore genuine by
 *  construction. */
export function unsealPersonaMarkers(text: string, nonce: string = activePersonaNonce()): string {
  const pattern = new RegExp(
    `${agentBlockSource(nonce)}|${templateSource(nonce)}|${FOREIGN_SEALED_SOURCE}|${ANY_MARKER_OPEN_SOURCE}`,
    'g',
  );
  return text.replace(
    pattern,
    (whole: string, agentId?: string, guidance?: string, templateId?: string, foreign?: string) => {
      if (agentId !== undefined) {
        return canonicalAgentBlock(agentId, guidance!.replace(ANY_MARKER_OPEN, '[[ '));
      }
      if (templateId !== undefined) return canonicalTemplateMarker(templateId);
      if (foreign !== undefined) return defangPersonaMarker(whole);
      return '[[ ';
    },
  );
}

const CANONICAL_MARKERS = new RegExp(
  `\\[\\[HAIVE_AGENT_DEFINITION:(${ID})\\]\\]|\\[\\[HAIVE_TEMPLATE_PERSONA:(${ID})\\]\\]|\\[\\[HAIVE_AGENT_DEFINITION_END\\]\\]`,
  'g',
);

/** At-rest text back to sealed text, for a prompt Haive itself stored (`unsealPersonaMarkers`
 *  already broke whatever was not genuine when it was stored). Never apply it to text a change or an
 *  agent could have written. */
export function sealPersonaMarkers(text: string, nonce: string = activePersonaNonce()): string {
  checked(nonce);
  return text.replace(CANONICAL_MARKERS, (_whole, agentId?: string, templateId?: string) => {
    if (agentId !== undefined) return `[[HAIVE_AGENT_DEFINITION:${agentId}#${nonce}]]`;
    if (templateId !== undefined) return `[[HAIVE_TEMPLATE_PERSONA:${templateId}#${nonce}]]`;
    return `[[HAIVE_AGENT_DEFINITION_END#${nonce}]]`;
  });
}
