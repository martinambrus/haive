import { describe, expect, it } from 'vitest';
import { liveAppUrl } from './_browser-runtime.js';

const setup = { offered: 'https://p.ddev.site:33001', selected: null };

describe('liveAppUrl with free text from the setup field', () => {
  it('keeps a typed bare path as a page on the live app', () => {
    expect(liveAppUrl('ddev', 'https://p.ddev.site:33002', '/orders?x=1', setup)).toBe(
      'https://p.ddev.site:33002/orders?x=1',
    );
  });

  it('keeps a typed bare path on the app runner', () => {
    expect(
      liveAppUrl('app-runner', 'http://localhost:3000', '/orders', {
        offered: 'http://localhost:3000',
        selected: null,
      }),
    ).toBe('http://localhost:3000/orders');
  });

  it('keeps a typed bare path through a second resolution after the port moved', () => {
    const typed = { offered: 'https://p.ddev.site:33001', selected: '/orders?x=1' };
    const first = liveAppUrl('ddev', 'https://p.ddev.site:33002', typed.selected, typed);
    expect(first).toBe('https://p.ddev.site:33002/orders?x=1');

    expect(liveAppUrl('ddev', 'https://p.ddev.site:33003', first, typed)).toBe(
      'https://p.ddev.site:33003/orders?x=1',
    );
  });

  it('keeps a typed bare path when the runner was down at setup', () => {
    const typed = { offered: 'https://p.ddev.site', selected: '/orders' };
    const first = liveAppUrl('ddev', 'https://p.ddev.site:33002', typed.selected, typed);

    expect(liveAppUrl('ddev', 'https://p.ddev.site:33001', first, typed)).toBe(
      'https://p.ddev.site:33001/orders',
    );
  });

  it('does not turn a path starting with two slashes into another host', () => {
    expect(liveAppUrl('ddev', 'https://p.ddev.site:33002', '//evil.example/x', setup)).toBe(
      'https://p.ddev.site:33002',
    );
  });

  it('falls back to the live address for other text it cannot read as an address', () => {
    expect(liveAppUrl('ddev', 'https://p.ddev.site:33002', 'p.ddev.site/orders', setup)).toBe(
      'https://p.ddev.site:33002',
    );
  });
});
