import { expect, it } from 'vitest';
import { implementationChecksSettingsSchema } from '../src/schemas/repos.js';

it.each([true, false])('accepts the boolean setting %s', (checksInImplementation) => {
  expect(implementationChecksSettingsSchema.parse({ checksInImplementation })).toEqual({
    checksInImplementation,
  });
});
it.each(['true', 1, null, undefined])(
  'refuses %j as a stored setting',
  (checksInImplementation) => {
    expect(implementationChecksSettingsSchema.safeParse({ checksInImplementation }).success).toBe(
      false,
    );
  },
);
