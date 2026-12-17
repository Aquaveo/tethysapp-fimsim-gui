import { afterEach, describe, expect, it } from 'vitest';
import { logoutUrl, signedInUsername } from '../session';

function mountRoot(attrs: Record<string, string>) {
  const root = document.createElement('div');
  root.id = 'root';
  for (const [k, v] of Object.entries(attrs)) root.setAttribute(k, v);
  document.body.appendChild(root);
}

afterEach(() => { document.body.innerHTML = ''; });

describe('session', () => {
  it('reads the user and logout route the template put on #root', () => {
    mountRoot({ 'data-username': 'reshma', 'data-logout-url': '/accounts/logout/' });
    expect(signedInUsername()).toBe('reshma');
    expect(logoutUrl()).toBe('/accounts/logout/');
  });

  it('is empty, not an error, when the page does not say', () => {
    mountRoot({});
    expect(signedInUsername()).toBe('');
    expect(logoutUrl()).toBe('');
  });

  it('is empty when there is no #root at all', () => {
    expect(signedInUsername()).toBe('');
    expect(logoutUrl()).toBe('');
  });
});
