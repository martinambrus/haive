// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const HEX = '8a3fa9f3d1134fe4a59aa8c42f2106db';
vi.mock('@/components/markdown/mermaid-loader', () => ({
  renderMermaid: async () => `<svg><g id="r-flowchart-pnode${HEX}-1"><rect /></g></svg>`,
}));
const { PlanGraph } = await import('./plan-graph');

const capture = vi.fn();
beforeEach(() => {
  capture.mockClear();
  HTMLElement.prototype.setPointerCapture = capture;
});
afterEach(cleanup);

async function graph() {
  const { container } = render(<PlanGraph source="flowchart LR" onNodeClick={() => {}} />);
  await waitFor(() => expect(container.querySelector('rect')).toBeTruthy());
  const canvas = container.querySelector<HTMLElement>('.cursor-grab')!;
  const moved = canvas.firstElementChild as HTMLElement;
  return { box: container.querySelector('rect')!, transform: () => moved.style.transform };
}

// A captured pointer sends its click to the canvas, so the box under it never gets one.
it('leaves the pointer alone while a press stays in place', async () => {
  const { box, transform } = await graph();
  fireEvent.pointerDown(box, { clientX: 10, clientY: 10, buttons: 1 });
  fireEvent.pointerMove(box, { clientX: 12, clientY: 11, buttons: 1 });
  fireEvent.pointerUp(box);
  expect(capture).not.toHaveBeenCalled();
  expect(transform()).toMatch(/translate\(0px/);
});

it('captures the pointer once a drag starts, and pans', async () => {
  const { box, transform } = await graph();
  fireEvent.pointerDown(box, { clientX: 10, clientY: 10, buttons: 1 });
  fireEvent.pointerMove(box, { clientX: 40, clientY: 30, buttons: 1 });
  fireEvent.pointerMove(box, { clientX: 50, clientY: 30, buttons: 1 });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(transform()).toContain('translate(40px, 20px)');
});

it('stops when the button was released outside the canvas', async () => {
  const { box, transform } = await graph();
  fireEvent.pointerDown(box, { clientX: 10, clientY: 10, buttons: 1 });
  fireEvent.pointerMove(box, { clientX: 90, clientY: 90, buttons: 0 });
  expect(capture).not.toHaveBeenCalled();
  expect(transform()).toMatch(/translate\(0px/);
});
