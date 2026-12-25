'use client';

import { useState } from 'react';
import { Card } from '@/components/ui';
import { FormRenderer } from '@/components/form-renderer';
import {
  readReplacements,
  replacementSchema,
  type ReplacementQuestion,
} from '@/lib/task-type-draft-carry';

export function ReplacedStepsQuestion({
  question,
  disabled,
  onConfirm,
}: {
  question: ReplacementQuestion;
  disabled: boolean;
  onConfirm: (replacements: Map<string, string>) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <Card>
      <FormRenderer
        schema={replacementSchema(question)}
        disabled={disabled}
        errorMessage={error}
        onSubmit={(values) => {
          const answer = readReplacements(values, question.added, question.moved);
          if ('error' in answer) {
            setError(answer.error);
            return;
          }
          setError(null);
          onConfirm(answer.replacements);
        }}
      />
    </Card>
  );
}
