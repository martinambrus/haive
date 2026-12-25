import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { AdminMailCard } from './admin-mail-card';
import { api } from '@/lib/api-client';
import {
  buttons,
  createRenderer,
  findAll,
  fire,
  textOf,
  type Renderer,
} from '../../test/render-tree';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../test/render-tree')).reactHooks,
}));
vi.mock('react-dom', async (original) => ({
  ...(await original<typeof import('react-dom')>()),
  createPortal: (children: unknown) => children,
}));
vi.mock('@/lib/api-client', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn() } }));
const saved = {
  enabled: true,
  smtpHost: 'mailpit',
  smtpPort: 1025,
  secure: false,
  user: '',
  from: 'haive@example.test',
  fromName: 'Haive',
  passwordSet: true,
};
let view: Renderer;
let events: EventTarget;
let mounted = true;
beforeEach(() => {
  vi.clearAllMocks();
  mounted = true;
  events = new EventTarget();
  vi.stubGlobal('document', {
    body: {},
    activeElement: null,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  vi.mocked(api.get).mockResolvedValue(saved);
  vi.mocked(api.put).mockResolvedValue(saved);
  vi.mocked(api.post).mockResolvedValue({ ok: true });
});
afterEach(() => {
  mounted = false;
  view?.draw();
  vi.unstubAllGlobals();
});
async function mount() {
  view = createRenderer(() => (mounted ? createElement(AdminMailCard) : null));
  view.draw();
  await view.flush();
  return view;
}
const field = (label: string) =>
  findAll(view.tree(), (node) => node.tag === 'input' && node.props['aria-label'] === label)[0]!;
const submit = () => {
  const form = findAll(view.tree(), (node) => node.tag === 'form')[0]!;
  (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
};
describe('admin Mail card', () => {
  it('renders settings and saves while omitting a blank password', async () => {
    await mount();
    expect(textOf(view.tree())).toContain('Mail');
    expect(field('SMTP host').props.value).toBe('mailpit');
    expect(field('SMTP password').props.type).toBe('password');
    expect(field('SMTP password').props.value).toBe('');
    fire.type(field('SMTP host'), 'relay.internal');
    view.draw();
    submit();
    await view.flush();
    expect(api.put).toHaveBeenCalledWith('/admin/mail', {
      ...saved,
      smtpHost: 'relay.internal',
      passwordSet: undefined,
    });
  });
  it('sends an entered password once and clears it after saving', async () => {
    await mount();
    fire.type(field('SMTP password'), 'new-password');
    view.draw();
    submit();
    await view.flush();
    expect(api.put).toHaveBeenCalledWith(
      '/admin/mail',
      expect.objectContaining({ password: 'new-password' }),
    );
    expect(field('SMTP password').props.value).toBe('');
  });
  it('opens the test dialog, sends to the typed address and displays a typed refusal', async () => {
    vi.mocked(api.post).mockResolvedValue({
      ok: false,
      code: 'mail_disabled',
      error: 'Mail is disabled.',
    });
    await mount();
    fire.click(buttons(view.tree(), /^send test$/i)[0]!);
    view.draw();
    fire.type(field('Test recipient'), 'test@example.test');
    view.draw();
    const forms = findAll(view.tree(), (node) => node.tag === 'form');
    (forms.at(-1)!.props.onSubmit as (event: { preventDefault: () => void }) => void)({
      preventDefault() {},
    });
    await view.flush();
    expect(api.post).toHaveBeenCalledWith('/admin/mail/test', { to: 'test@example.test' });
    expect(textOf(view.tree())).toContain('Mail is disabled.');
  });
  it('Escape closes the shared test dialog', async () => {
    await mount();
    fire.click(buttons(view.tree(), /^send test$/i)[0]!);
    view.draw();
    expect(findAll(view.tree(), (node) => node.props.role === 'dialog')).toHaveLength(1);
    const event = new Event('keydown');
    Object.defineProperty(event, 'key', { value: 'Escape' });
    events.dispatchEvent(event);
    view.draw();
    expect(findAll(view.tree(), (node) => node.props.role === 'dialog')).toHaveLength(0);
    expect(api.post).not.toHaveBeenCalled();
  });
  it('locks every field while a save is pending, so later edits are not overwritten', async () => {
    let finish: (value: typeof saved) => void = () => {};
    vi.mocked(api.put).mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await mount();
    submit();
    await view.flush();
    const inputs = findAll(view.tree(), (node) => node.tag === 'input');
    expect(inputs.length).toBeGreaterThan(0);
    expect(inputs.every((node) => node.props.disabled === true)).toBe(true);
    finish(saved);
    await view.flush();
    expect(
      findAll(view.tree(), (node) => node.tag === 'input').every((node) => !node.props.disabled),
    ).toBe(true);
  });
  it('says an unreadable stored password must be entered again, and sends no flag back', async () => {
    const unreadable = { ...saved, passwordSet: false, passwordUnreadable: true };
    vi.mocked(api.get).mockResolvedValue(unreadable);
    await mount();
    expect(textOf(view.tree())).toContain('The stored password is unreadable, enter it again.');
    submit();
    await view.flush();
    expect(vi.mocked(api.put).mock.calls[0]![1]).not.toHaveProperty('passwordUnreadable');
  });
  it('asks for the stored password again or a clear once the mail server moves', async () => {
    await mount();
    const note = () => textOf(view.tree()).includes('enter it again or clear it');
    const change = (act: () => void) => {
      act();
      view.draw();
    };
    expect(note()).toBe(false);
    change(() => fire.type(field('SMTP host'), 'other.internal'));
    expect(note()).toBe(true);
    change(() => fire.type(field('SMTP host'), 'MailPit'));
    expect(note()).toBe(false);
    change(() => fire.type(field('SMTP port'), '2525'));
    expect(note()).toBe(true);
    change(() => fire.type(field('SMTP port'), '1025'));
    change(() => fire.check(field('TLS on connect'), true));
    expect(note()).toBe(true);
    change(() => fire.type(field('SMTP password'), 'new-password'));
    expect(note()).toBe(false);
  });
  it('clears the stored password with its checkbox and sends no password', async () => {
    await mount();
    fire.type(field('SMTP host'), 'other.internal');
    view.draw();
    fire.type(field('SMTP password'), 'typed-then-cleared');
    view.draw();
    fire.check(field('Clear stored password'), true);
    view.draw();
    expect(field('SMTP password').props.disabled).toBe(true);
    expect(field('SMTP password').props.value).toBe('');
    expect(textOf(view.tree())).not.toContain('enter it again or clear it');
    vi.mocked(api.put).mockResolvedValue({ ...saved, passwordSet: false });
    submit();
    await view.flush();
    expect(api.put).toHaveBeenCalledWith('/admin/mail', {
      ...saved,
      smtpHost: 'other.internal',
      passwordSet: undefined,
      clearPassword: true,
    });
    expect(
      findAll(view.tree(), (node) => node.props['aria-label'] === 'Clear stored password'),
    ).toHaveLength(0);
  });
});
