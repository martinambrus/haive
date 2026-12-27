import type { ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** Register before the caller's close handler so it sees the final text from this pipe. */
export function onChildText(
  child: ChildProcess,
  pipe: 'stdout' | 'stderr',
  onText: (text: string) => void,
): void {
  const stream = child[pipe];
  if (!stream) return;
  const decoder = new StringDecoder('utf8');
  stream.on('data', (chunk: Buffer) => {
    const text = decoder.write(chunk);
    if (text) onText(text);
  });
  child.once('close', () => {
    const tail = decoder.end();
    if (tail) onText(tail);
  });
}
