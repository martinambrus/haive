import { describe, expect, it, vi } from 'vitest';
import { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FormRenderer } from '@/components/form-renderer';
import { ReplacedStepsQuestion } from './task-type-replaced-steps';

// No DOM environment in this package: the component is called as a function, so its one state hook
// is stubbed, and the submit handler is read off the element it returns.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: (initial: unknown) => [
    typeof initial === 'function' ? (initial as () => unknown)() : initial,
    () => {},
  ],
}));

type Submit = (values: Record<string, unknown>) => void;

function submitter(added: string[], onConfirm: (replacements: Map<string, string>) => void) {
  const card = ReplacedStepsQuestion({
    question: { added, candidates: [{ slug: 'list', settings: ['description'] }] },
    disabled: false,
    onConfirm,
  }) as ReactElement<{ children: ReactNode }>;
  const form = card.props.children as ReactElement<{ onSubmit: Submit }>;
  expect(form.type).toBe(FormRenderer);
  return form.props.onSubmit;
}

describe('ReplacedStepsQuestion', () => {
  const html = renderToStaticMarkup(
    <ReplacedStepsQuestion
      question={{
        added: ['scan'],
        candidates: [{ slug: 'list', settings: ['custom tools', 'description'] }],
      }}
      disabled={false}
      onConfirm={() => {}}
    />,
  );

  it('offers each new step none or a removed step, naming its settings', () => {
    expect(html).toContain('Did the draft rename a step?');
    expect(html).toContain('&quot;scan&quot; replaces');
    expect(html).toContain('None: it is a new step');
    expect(html).toContain('list (custom tools, description)');
    expect(html).toContain('Carry settings over');
  });

  it('confirms the chosen replacements', () => {
    const onConfirm = vi.fn();
    submitter(['scan'], onConfirm)({ 'replaces:scan': 'list' });
    expect(onConfirm).toHaveBeenCalledWith(new Map([['scan', 'list']]));
  });

  it('confirms nothing when one removed step is chosen for two new ones', () => {
    const onConfirm = vi.fn();
    submitter(['scan', 'find'], onConfirm)({ 'replaces:scan': 'list', 'replaces:find': 'list' });
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('ReplacedStepsQuestion about a moved step', () => {
  const question = {
    added: [],
    candidates: [],
    moved: [
      {
        slug: 'kept',
        own: ['agent pool'],
        sources: [{ slug: 'list', settings: ['description'] }],
      },
    ],
  };

  it('offers its own settings or those of the source', () => {
    const html = renderToStaticMarkup(
      <ReplacedStepsQuestion question={question} disabled={false} onConfirm={() => {}} />,
    );
    expect(html).toContain('Did the draft move a step?');
    expect(html).toContain('&quot;kept&quot; took over the content of &quot;list&quot;');
    expect(html).toContain('Keep its own settings (agent pool)');
    expect(html).toContain('Take those of &quot;list&quot; (description)');
  });

  it('confirms the chosen source', () => {
    const onConfirm = vi.fn();
    const card = ReplacedStepsQuestion({
      question,
      disabled: false,
      onConfirm,
    }) as ReactElement<{ children: ReactNode }>;
    const form = card.props.children as ReactElement<{ onSubmit: Submit }>;
    form.props.onSubmit({ 'replaces:kept': 'list' });
    expect(onConfirm).toHaveBeenCalledWith(new Map([['kept', 'list']]));
  });
});
