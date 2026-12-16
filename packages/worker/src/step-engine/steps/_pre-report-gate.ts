/** Assignment contract: append after the fallback persona and reply shape. */
export function preReportGate({
  citation = 'Cite the file and line you read.',
  severity,
  outOfScope,
}: {
  citation?: string;
  severity: string;
  outOfScope?: string;
}): string {
  return [
    'PRE-REPORT GATE — applies regardless of any repository agent definition or fallback persona.',
    'Before reporting each finding:',
    `1. ${citation}`,
    '2. Name the concrete failure: which input or state leads to which wrong result.',
    '3. For a contract you claim is broken, read its callers or readers and confirm what they expect.',
    `4. ${severity}`,
    '5. Check these known false-positive shapes before treating an observation as a defect:',
    '   - A guard for an input or state no caller or external entry point can produce.',
    '   - A style preference or a request for narration without a concrete correctness or clarity problem.',
    '   - An established repository pattern called defective without showing why it fails here.',
    '   - A speculative performance claim without a demonstrated hot path or unbounded work.',
    '   - An unrequested feature presented as a missing requirement rather than a broken existing contract.',
    ...(outOfScope ? [outOfScope] : []),
    'Report EVERY finding that passes this gate in full — never just counts.',
    'No findings is a valid answer. Use the existing reply shape with an empty findings/issues list.',
  ].join('\n');
}
