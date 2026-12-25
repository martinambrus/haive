import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { CredentialModal } from './credential-modal';
import { createRenderer, findAll, fire, textOf, type Renderer } from '../../test/render-tree';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  ...(await import('../../test/render-tree')).reactHooks,
}));
vi.mock('react-dom', async (original) => ({
  ...(await original<typeof import('react-dom')>()),
  createPortal: (children: unknown) => children,
}));
vi.mock('@/lib/api-client', () => ({ api: { put: vi.fn(), post: vi.fn() } }));

const credential = {
  id: 'c1',
  label: 'work',
  host: 'git.example.com',
  provider: 'gitea',
  apiBaseUrl: null,
  gitName: null,
  gitEmail: null,
};
let view: Renderer;
let mounted = true;
beforeEach(() => {
  mounted = true;
  const events = new EventTarget();
  vi.stubGlobal('document', {
    body: {},
    activeElement: null,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
});
afterEach(() => {
  mounted = false;
  view?.draw();
  vi.unstubAllGlobals();
});

async function mount() {
  view = createRenderer(() =>
    mounted
      ? createElement(CredentialModal, {
          open: true,
          onClose: () => {},
          onCreated: () => {},
          credential,
        })
      : null,
  );
  view.draw();
  await view.flush();
}
const byId = (id: string) => findAll(view.tree(), (node) => node.props.id === id)[0]!;
const type = (id: string, value: string) => {
  fire.type(byId(id), value);
  view.draw();
};
const note = () => textOf(view.tree()).includes('enter the secret again');

describe('CredentialModal editing where the secret is sent', () => {
  it('asks for the secret again once the edit would send it elsewhere', async () => {
    await mount();
    expect(note()).toBe(false);
    type('cred-host', 'Git.Example.com');
    expect(note()).toBe(false);
    type('cred-host', 'other.example.com');
    expect(note()).toBe(true);
    type('cred-secret', 'typed-again');
    expect(note()).toBe(false);
    type('cred-secret', '');
    type('cred-host', 'git.example.com');
    type('cred-provider', 'bitbucket_cloud');
    expect(note()).toBe(true);
    expect(byId('cred-secret').props.placeholder).toBe('enter the secret again');
  });
});
