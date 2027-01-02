/** Opening banner; host plumbing, not part of the module contract. */
export const UNTRUSTED_OPEN = '===== BEGIN UNTRUSTED AGENT TEXT =====';

/** Closing banner; host plumbing, not part of the module contract. */
export const UNTRUSTED_CLOSE = '===== END UNTRUSTED AGENT TEXT =====';

/** Reserved dispatch syntax in quoted text must stay text, including incomplete openings.
 * One space breaks recognition without concealing what was quoted. */
export const neutralisePersonaMarkers = (s: string): string =>
  s.replace(
    /\[\[(HAIVE_AGENT_DEFINITION:|HAIVE_AGENT_DEFINITION_END|HAIVE_PASTED_PERSONA:|HAIVE_TEMPLATE_PERSONA:)/g,
    '[[ $1',
  );

/** Collapse structural fence runs and break persona syntax in untrusted text. */
export const fenceSafe = (s: string): string =>
  neutralisePersonaMarkers(s.replace(/={4,}/g, '==='));

/** Controls that cannot appear on a prompt line (TAB excepted);
 *  host plumbing, not part of the module contract. */
export const LINE_BREAK = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;

/** Whether a name survives a prompt line and fence unchanged;
 *  host plumbing, not part of the module contract. */
export const isListableName = (name: string): boolean =>
  !LINE_BREAK.test(name) && fenceSafe(name) === name;

/** Wrap ONE block of agent-authored text in the fence. Called at PROMPT-BUILD time, for
 *  the same persisted-state reason `fencedDebtBlock` gives.
 *
 *  Headings and the instructions ABOUT a block stay outside the call: what a prompt
 *  REQUIRES of a fenced block ("every one of these MUST appear", "copy the ids verbatim")
 *  is the prompt speaking, and burying it inside the fence would void it.
 *
 *  `UNTRUSTED_FENCE_LEGEND` says once, above the first call, what the banners mean.
 *  dag-executor's three hand-rolled fences share these banner constants and fenceSafe,
 *  while each keeps its own intro naming who wrote the text. */
export function fencedAgentBlock(body: string): string {
  return [UNTRUSTED_OPEN, fenceSafe(body), UNTRUSTED_CLOSE].join('\n');
}
