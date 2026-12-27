import { EventEmitter } from 'node:events';
import { vi } from 'vitest';

export class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn((_signal: string) => true);
}
