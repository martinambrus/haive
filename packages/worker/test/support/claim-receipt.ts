import { onTestFinished, vi, expect } from 'vitest';
import { schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService } from '@haive/shared';
import { readClaimContext, renderClaimNotice } from '@haive/shared/task-claims';
import * as inbox from '../../src/step-engine/claim-inbox.js';

export const switches = ['on', 'claims off', 'announce off'] as const;
export const notice = {
  eventId: 'event',
  repositoryId: 'repo',
  claimedAt: 'tenure',
  text: renderClaimNotice({
    kind: 'rename',
    paths: ['a'],
    components: [],
    summary: 'PRIVATE',
    sameOwnerAtSend: true,
  }),
};

export function watchInbox(db: Database, mode: (typeof switches)[number]) {
  const gate = vi.spyOn(configService, 'getFresh').mockImplementation(async (key) => {
    if (key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED) return String(mode !== 'claims off');
    if (key === CONFIG_KEYS.CROSS_TASK_ANNOUNCE_ENABLED) return String(mode !== 'announce off');
    return null;
  });
  const select = vi.spyOn(db, 'select');
  const peek = vi.spyOn(inbox, 'peekClaimInbox');
  if (mode === 'on') peek.mockResolvedValue([notice]);
  const reserve = vi.spyOn(inbox, 'reserveClaimNotices').mockResolvedValue(undefined);
  const release = vi.spyOn(inbox, 'returnUnstartedNotices').mockResolvedValue(undefined);
  onTestFinished(() => {
    gate.mockRestore();
    select.mockRestore();
    peek.mockRestore();
    reserve.mockRestore();
    release.mockRestore();
  });
  const checkDisabled = () => {
    expect(gate).toHaveBeenCalledWith(CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED);
    expect(gate).toHaveBeenCalledWith(CONFIG_KEYS.CROSS_TASK_ANNOUNCE_ENABLED);
    expect(
      select.mock.calls.some(
        ([fields]) =>
          (fields as { delivery?: unknown })?.delivery === schema.taskClaimEventDeliveries,
      ),
    ).toBe(false);
    expect(reserve).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  };
  return { peek, reserve, release, checkDisabled };
}

export function checkReceipt(row: Record<string, unknown>, spec: unknown, delivered: boolean) {
  for (const body of [String(row.prompt), JSON.stringify(spec)]) {
    expect(body.split('PRIVATE')).toHaveLength(delivered ? 2 : 1);
    expect(body).not.toContain('haive-claims');
  }
  if (delivered) {
    expect(row.claimContext).toMatchObject({
      inboundExposed: true,
      canSend: false,
      eventIds: ['event'],
      channel: 'prompt',
    });
    expect(readClaimContext(row.claimContext)).toBeNull();
  } else expect(row.claimContext).not.toEqual(expect.objectContaining({ inboundExposed: true }));
}
