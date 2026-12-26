import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { suppressNovncCloseLog } from './suppress-novnc-log';

const logged = vi.fn();
const original = console.error;

beforeAll(() => {
  vi.stubGlobal('window', {});
  console.error = logged;
  suppressNovncCloseLog();
});
beforeEach(() => logged.mockClear());
afterAll(() => {
  console.error = original;
  vi.unstubAllGlobals();
});

it.each([
  'Failed when connecting: Connection closed (code: 1006)',
  'Failed when connecting: Connection closed (code: 4430, reason: web exited)',
])('drops the noVNC line the panel already handles: %s', (line) => {
  console.error(line);
  expect(logged).not.toHaveBeenCalled();
});

it.each(['Failed when connecting: Connection closed (code: 1011)', 'the port is 4430', 'boom'])(
  'lets another error through: %s',
  (line) => {
    console.error(line);
    expect(logged).toHaveBeenCalledWith(line);
  },
);
