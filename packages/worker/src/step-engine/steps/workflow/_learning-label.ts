import { createHash } from 'node:crypto';

// Scope labels to both the task and the incident so a refinement quoting a prior draft
// cannot silently rebind a label when a ranked list changes.
export function learningLabel(kind: 'F' | 'G' | 'P' | 'D', taskId: string, id: string): string {
  return (
    kind +
    createHash('sha256')
      .update(JSON.stringify([taskId, id]))
      .digest('hex')
      .slice(0, 12)
  );
}

// Strip only rendered host markers. The original proposal still identifies the operation on replay.
export function stripLearningLabels(text: string): string {
  return text.replace(/\[[FGPD][0-9a-f]{12}\]/g, '');
}
