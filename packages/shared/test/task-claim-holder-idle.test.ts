import { describe, expect, it, vi } from 'vitest';
import { configService } from '../src/config/config.service.js';
import {
  holderWaitingOnPerson,
  holderIdleThresholdMinutes,
} from '../src/task-claim-holder-idle.js';
const nowMs = Date.UTC(2026, 11, 20, 12);
const holder = (minutes = 60) => ({
  status: 'waiting_user',
  pausedAt: null,
  deadAt: null,
  step: {
    status: 'waiting_form',
    waitingStartedAt: new Date(nowMs - minutes * 60_000),
    claimWaitId: null,
    providerWaitProviderId: null,
    integrationWait: null,
  },
});
describe('holder human wait, fixed database clock', () => {
  it.each([
    [59, false],
    [60, true],
    [61, true],
  ])('%s minutes -> %s', (minutes, expected) => {
    expect(holderWaitingOnPerson(holder(Number(minutes)), nowMs, 60)).toBe(expected);
  });
  it('counts PR review as a person wait', () => {
    expect(holderWaitingOnPerson({ ...holder(), status: 'waiting_pr' }, nowMs, 60)).toBe(true);
  });
  it.each(['running', 'queued', 'failed', 'completed', 'cancelled'])(
    'excludes task status %s',
    (status) => {
      expect(holderWaitingOnPerson({ ...holder(), status }, nowMs, 60)).toBe(false);
    },
  );
  it('excludes answered forms, agent work and every slot wait', () => {
    for (const patch of [
      { waitingStartedAt: null },
      { status: 'running' },
      { status: 'waiting_cli' },
      { status: 'pending' },
      { providerWaitProviderId: 'provider' },
      { integrationWait: { causes: [{}] } },
    ])
      expect(
        holderWaitingOnPerson({ ...holder(), step: { ...holder().step, ...patch } }, nowMs, 60),
      ).toBe(false);
    expect(holderWaitingOnPerson({ ...holder(), pausedAt: new Date() }, nowMs, 60)).toBe(false);
    expect(holderWaitingOnPerson({ ...holder(), budgetParkedAt: new Date() }, nowMs, 60)).toBe(
      false,
    );
    expect(holderWaitingOnPerson({ ...holder(), deadAt: new Date() }, nowMs, 60)).toBe(false);
    expect(holderWaitingOnPerson({ ...holder(), step: null }, nowMs, 60)).toBe(false);
  });
  it.each([null, '', '0', '-1', '1.5', '12oops', 'NaN'])(
    'invalid config %s uses 60',
    async (value) => {
      const spy = vi.spyOn(configService, 'get').mockResolvedValue(value);
      try {
        expect(await holderIdleThresholdMinutes()).toBe(60);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it('reads a valid threshold through ConfigService', async () => {
    const spy = vi.spyOn(configService, 'get').mockResolvedValue('25');
    try {
      expect(await holderIdleThresholdMinutes()).toBe(25);
    } finally {
      spy.mockRestore();
    }
  });
});

it.each(['waiting_user', 'waiting_pr'])(
  'excludes newly opened claim guidance after a two-hour park (%s) and a pending park',
  (status) => {
    // Guidance opened a second ago; its stamp still identifies the two-hour-old park.
    const guidance = { ...holder(120), status, step: { ...holder(120).step, claimWaitId: 'park' } };
    expect(holderWaitingOnPerson(guidance, nowMs, 60)).toBe(false);
    expect(
      holderWaitingOnPerson(
        { ...guidance, step: { ...guidance.step, status: 'pending' } },
        nowMs,
        60,
      ),
    ).toBe(false);
  },
);
