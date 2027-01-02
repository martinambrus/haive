import type { FormSchema } from '@haive/shared';
import { redactGitUrl } from '@haive/shared/schemas';
import { PUSH_MISMATCH, type PushOriginSnapshot } from '../repo/git-push.js';
import { code } from './markdown-literal.js';

/** The checkbox names a single destination. A separate note lists multiple addresses. */
export function pushDestination(
  origin: Partial<PushOriginSnapshot>,
  format = (address: string) => address,
): string {
  if (origin.addresses) return '';
  const address = origin.originWithheld
    ? 'address withheld'
    : origin.originUrl
      ? redactGitUrl(origin.originUrl)
      : 'origin';
  return ` (${format(address)})`;
}

export function pushOriginNote(
  origin: Partial<PushOriginSnapshot>,
  refusal: string | false = PUSH_MISMATCH,
  showSingle = false,
): FormSchema['fields'] {
  const { addresses } = origin;
  if (!addresses && showSingle && origin.originUrl)
    return [
      {
        type: 'note',
        id: 'originAddresses',
        label: 'Push destination',
        variant: 'info',
        body:
          'Push: ' +
          code(origin.originWithheld ? 'address withheld' : redactGitUrl(origin.originUrl)),
      },
    ];
  if (addresses) {
    const refused = addresses.mismatch && refusal;
    const lines = [
      `Fetch: ${addresses.fetch.map(code).join(', ')}`,
      `Push: ${addresses.push.map(code).join(', ')}`,
    ];
    if (addresses.pushDiffers) lines.push('The push address differs from the first fetch address.');
    if (
      (refused || addresses.pushDiffers) &&
      addresses.fetch[0] !== 'address withheld' &&
      addresses.fetch.concat(addresses.push).every((url) => url === addresses.fetch[0])
    )
      lines.push(
        'The addresses differ only in a hidden part (a login, query or fragment) or in spelling, such as an explicit port or letter case.',
      );
    if (refused) lines.push(refused);
    return [
      {
        type: 'note',
        id: 'originAddresses',
        label: refused ? 'Push will be refused' : 'Origin addresses',
        variant: refused ? 'warning' : 'info',
        body: lines.join('\n\n'),
      },
    ];
  }

  return [];
}
