import type { FormField, FormSchema } from '@haive/shared';
import { fieldLengthIssue, isFieldRequired, requiredValueIssue } from '@haive/shared/schemas';
import { isFieldVisible } from './form-visibility';

export type FormValues = Record<string, unknown>;

export function validateRequired(schema: FormSchema, values: FormValues): string | null {
  return checkFields(schema.fields, values);
}

function checkFields(
  fields: readonly FormField[],
  values: FormValues,
  parentVisible = true,
): string | null {
  for (const field of fields) {
    // A field the renderer hides is one the user cannot fill, so holding its
    // `required` flag against them rejects a submission they have no way to
    // complete — the error even names a field that is not on screen. Server-side
    // `validateFormValues` has skipped hidden fields since the gate-4-push bug;
    // this side was missed, which left the same shape failing in the browser
    // instead (11a-gate-4-push's `remoteUrl`, required behind an unticked `push`).
    const visible = parentVisible && isFieldVisible(field, values);
    if (field.type === 'accordion') {
      for (const item of field.items) {
        const issue = checkFields(item.fields, values, visible);
        if (issue) return issue;
      }
      continue;
    }
    const value = values[field.id];
    const issue = fieldLengthIssue(field, value);
    if (issue) return issue;
    if (!visible || !isFieldRequired(field, values)) continue;
    const required = requiredValueIssue(field, value);
    if (required) return required;
  }
  return null;
}
