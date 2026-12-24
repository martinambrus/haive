// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const HEX = '8a3fa9f3d1134fe4a59aa8c42f2106db';
vi.mock('@/components/markdown/mermaid-loader', () => ({
  renderMermaid: async () => `<svg><g id="r-flowchart-pnode${HEX}-1"><rect /></g><path /></svg>`,
}));
const { PlanGraph } = await import('./plan-graph');

const capture = vi.fn();
beforeEach(() => {
  capture.mockClear();
  HTMLElement.prototype.setPointerCapture = capture;
});
afterEach(cleanup);

async function graph() {
  const open = vi.fn();
  const { container } = render(<PlanGraph source="flowchart LR" onNodeClick={open} />);
  await waitFor(() => expect(container.querySelector('rect')).toBeTruthy());
  const canvas = container.querySelector<HTMLElement>('.cursor-grab')!;
  const moved = canvas.firstElementChild as HTMLElement;
  return {
    open,
    canvas,
    box: container.querySelector('rect')!,
    line: container.querySelector('path')!,
    transform: () => moved.style.transform,
  };
}

// As the browser does it: once the canvas captured the pointer, everything after the press,
// the click included, goes to the canvas and not to the element under the pointer.
function press(on: Element, canvas: Element, to: [number, number]) {
  fireEvent.pointerDown(on, { clientX: 10, clientY: 10 });
  fireEvent.pointerMove(canvas, { clientX: to[0], clientY: to[1] });
  fireEvent.pointerUp(canvas);
  fireEvent.click(canvas);
}

it('opens the pressed node, also when the hand moved a little', async () => {
  const { open, box, canvas, transform } = await graph();
  press(box, canvas, [12, 11]);
  expect(open.mock.calls).toEqual([['8a3fa9f3-d113-4fe4-a59a-a8c42f2106db']]);
  expect(transform()).toMatch(/translate\(0px/);
});

it('pans on a drag from a node, and opens nothing', async () => {
  const { open, box, canvas, transform } = await graph();
  press(box, canvas, [50, 30]);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(transform()).toContain('translate(40px, 20px)');
  expect(open).not.toHaveBeenCalled();
});

it('opens nothing for a press beside the nodes', async () => {
  const { open, line, canvas } = await graph();
  press(line, canvas, [10, 10]);
  expect(open).not.toHaveBeenCalled();
});

it('opens the node of a click that came without a press', async () => {
  const { open, box } = await graph();
  fireEvent.click(box);
  expect(open).toHaveBeenCalledTimes(1);
});

it('ends the press when the browser cancels it', async () => {
  const { box, canvas, transform } = await graph();
  fireEvent.pointerDown(box, { clientX: 10, clientY: 10 });
  fireEvent.pointerCancel(canvas);
  fireEvent.pointerMove(canvas, { clientX: 90, clientY: 90 });
  expect(transform()).toMatch(/translate\(0px/);
});
