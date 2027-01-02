import { describe, expect, it } from 'vitest';
import { fieldsToFrame } from '../src/routes/cli-stream.js';

describe('steer delivery frames', () => {
  it.each([undefined, 'false', 'true'])('preserves delivery evidence (%s)', (delivered) => {
    const fields = ['stream', 'steer', 'id', 's', 'text', 'Continue'];
    if (delivered) fields.push('delivered', delivered);
    expect(fieldsToFrame(fields)).toEqual({
      type: 'steer',
      id: 's',
      text: 'Continue',
      ...(delivered === 'false' ? { delivered: false } : {}),
    });
  });
});
