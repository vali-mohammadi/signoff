import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../src/db.js';
import type { Desk } from '../src/desk.js';
import type { Role } from '../src/identity.js';
import { OidcClient } from '../src/oidc.js';
import { createReviewServer, type ReviewAuth } from '../src/web.js';
import { ada, lastAudit, makeDesk, quill, scout } from './helpers.js';
import { type MockProvider, startMockProvider } from './mock-oidc.js';

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function start(desk: Desk, auth: ReviewAuth): Promise<string> {
  const server = createReviewServer(desk, auth);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A browser stand-in: keeps cookies, does not follow redirects on its own. */
class Browser {
  cookies = new Map<string, string>();
  setCookies: string[] = [];

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { ...init.headers, cookie },
    });
    for (const line of response.headers.getSetCookie()) {
      this.setCookies.push(line);
      const [pair = ''] = line.split(';');
      const [name = '', ...value] = pair.split('=');
      if (value.join('=') === '') this.cookies.delete(name);
      else this.cookies.set(name, value.join('='));
    }
    return response;
  }

  post(url: string, fields: Record<string, string>): Promise<Response> {
    return this.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  }
}

const csrfOf = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

describe('review screen, token mode', () => {
  it('shows the pending queue with a diff, and approving publishes the next version', async () => {
    const { desk } = makeDesk();
    desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'Line one, <b>improved</b>.\n',
      note: 'Make it better.',
    });
    const base = await start(desk, { mode: 'token', identity: ada });
    const browser = new Browser();

    const page = await browser.request(base);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(html).toContain('Review queue <span class="count">1</span>');
    expect(html).toContain('Make it better.');
    expect(html).toContain(
      '<div class="line del"><span class="mark">-</span><span>Line one.</span></div>',
    );
    // Proposed text is shown as text, never as markup.
    expect(html).toContain('Line one, &lt;b&gt;improved&lt;/b&gt;.');
    expect(html).not.toContain('<b>improved</b>');

    const done = await browser.post(`${base}/proposals/1/review`, {
      csrf: csrfOf(html),
      decision: 'approve',
      comment: 'ok',
    });
    expect(done.status).toBe(303);
    const after = await (await browser.request(base)).text();
    expect(after).toContain('Approved proposal #1. handbook is now at version 2.');
    expect(after).toContain('Nothing is waiting for review.');
    expect(desk.readDocument(ada, { document_id: 'handbook' }).version).toBe(2);
  });

  it('refuses a form without the CSRF token, and changes nothing', async () => {
    const { desk } = makeDesk();
    desk.proposeChange(scout, { document_id: 'handbook', base_version: 1, content: 'x', note: '' });
    const base = await start(desk, { mode: 'token', identity: ada });
    const browser = new Browser();
    for (const csrf of ['', 'guess']) {
      const response = await browser.post(`${base}/proposals/1/review`, {
        csrf,
        decision: 'approve',
      });
      expect(response.status).toBe(403);
    }
    expect(desk.listProposals(ada, { status: 'pending' })).toHaveLength(1);
  });

  it('shows a version conflict as a message and applies the same rules as the MCP tools', async () => {
    const { desk } = makeDesk();
    desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'first',
      note: '',
    });
    desk.proposeChange(quill, {
      document_id: 'handbook',
      base_version: 1,
      content: 'second',
      note: '',
    });
    desk.proposeChange(ada, {
      document_id: 'handbook',
      base_version: 1,
      content: 'mine',
      note: '',
    });
    const base = await start(desk, { mode: 'token', identity: ada });
    const browser = new Browser();
    const html = await (await browser.request(base)).text();
    const csrf = csrfOf(html);
    // No buttons on her own proposal.
    expect(html).toContain('You wrote this proposal, so someone else has to review it.');
    expect(html).not.toContain('action="/proposals/3/review"');

    await browser.post(`${base}/proposals/1/review`, { csrf, decision: 'approve' });
    const stale = await (await browser.request(base)).text();
    expect(stale).toContain('based on v1, live is v2');
    await browser.post(`${base}/proposals/2/review`, { csrf, decision: 'approve' });
    expect(await (await browser.request(base)).text()).toContain(
      'Version conflict: proposal 2 was written against version 1',
    );
    // Posting the form by hand for her own proposal is refused by the desk.
    await browser.post(`${base}/proposals/3/review`, { csrf, decision: 'approve' });
    expect(await (await browser.request(base)).text()).toContain(
      'Not allowed: you wrote this proposal',
    );
    expect(desk.readDocument(ada, { document_id: 'handbook' })).toMatchObject({
      version: 2,
      content: 'first',
    });

    const audit = await (await browser.request(`${base}/audit`)).text();
    expect(audit).toContain('version conflict');
    expect(audit).toContain('self approval');
  });
});

describe('review screen, OAuth sign-in against a mock OpenID Connect provider', () => {
  let provider: MockProvider;
  let desk: Desk;
  let db: Db;
  let base: string;
  const reviewers: Record<string, Role> = { 'ada@example.com': 'editor' };

  beforeAll(async () => {
    provider = await startMockProvider();
  });
  afterAll(() => provider.close());

  async function open(): Promise<Browser> {
    ({ desk, db } = makeDesk());
    desk.proposeChange(scout, {
      document_id: 'handbook',
      base_version: 1,
      content: 'changed',
      note: '',
    });
    provider.fault = null;
    provider.user = { email: 'ada@example.com', email_verified: true, name: 'Ada' };
    // The redirect URI needs the port, which is only known after listen().
    const server = createReviewServer(desk, {
      mode: 'oidc',
      reviewers,
      secureCookies: false,
      client: {
        startLogin: () => client.startLogin(),
        finishLogin: (query, pending) => client.finishLogin(query, pending),
      } as OidcClient,
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = await OidcClient.discover({
      issuer: provider.issuer,
      clientId: 'signoff-test',
      redirectUri: `${base}/auth/callback`,
    });
    return new Browser();
  }

  /** /login, then the provider, and return the callback URL it sends the browser to. */
  async function throughProvider(browser: Browser): Promise<URL> {
    const login = await browser.request(`${base}/login`);
    expect(login.status).toBe(303);
    const atProvider = await fetch(String(login.headers.get('location')), { redirect: 'manual' });
    return new URL(String(atProvider.headers.get('location')));
  }

  it('signs in, sets a safe session cookie, and the session can approve', async () => {
    const browser = await open();
    expect((await browser.request(base)).status).toBe(401);

    const callback = await throughProvider(browser);
    const sent = provider.authorizeRequests.at(-1);
    expect(sent?.get('code_challenge_method')).toBe('S256');
    expect(sent?.get('scope')).toContain('openid');
    for (const name of ['state', 'nonce', 'code_challenge'])
      expect(sent?.get(name)?.length).toBeGreaterThan(40);

    const landed = await browser.request(callback.href);
    expect(landed.status).toBe(303);
    expect(landed.headers.get('location')).toBe('/');
    const sessionCookie = browser.setCookies.find((line) => line.startsWith('signoff_session='));
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/SameSite=Lax/);
    expect(lastAudit(db)).toMatchObject({
      actor: 'ada@example.com',
      role: 'editor',
      action: 'sign_in',
      outcome: 'ok',
    });

    const html = await (await browser.request(base)).text();
    expect(html).toContain('ada@example.com');
    await browser.post(`${base}/proposals/1/review`, { csrf: csrfOf(html), decision: 'approve' });
    expect(lastAudit(db)).toMatchObject({
      actor: 'ada@example.com',
      action: 'review_proposal',
      outcome: 'ok',
    });

    // The callback URL is single use: replaying it does not sign anyone in.
    const replay = new Browser();
    expect((await replay.request(callback.href)).status).toBe(400);

    await browser.post(`${base}/logout`, { csrf: csrfOf(html) });
    expect((await browser.request(base)).status).toBe(401);
  });

  it('refuses a callback with the wrong state', async () => {
    const browser = await open();
    const callback = await throughProvider(browser);
    callback.searchParams.set('state', 'state-from-somewhere-else');
    const response = await browser.request(callback.href);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('does not belong to the login you started');
    expect(JSON.parse(String(lastAudit(db).detail))).toEqual({ message: 'state_mismatch' });
    expect(browser.cookies.has('signoff_session')).toBe(false);
  });

  it('refuses a callback in a browser that did not start the login', async () => {
    const browser = await open();
    const callback = await throughProvider(browser);
    const victim = new Browser();
    expect((await victim.request(callback.href)).status).toBe(400);
    expect(victim.cookies.has('signoff_session')).toBe(false);
  });

  it.each([
    ['nonce', 'nonce_mismatch'],
    ['signature', 'invalid_id_token'],
    ['audience', 'invalid_id_token'],
    ['issuer', 'invalid_id_token'],
    ['expired', 'invalid_id_token'],
  ] as const)('refuses an id token with a wrong %s', async (fault, reason) => {
    const browser = await open();
    const callback = await throughProvider(browser);
    provider.fault = fault;
    const response = await browser.request(callback.href);
    expect(response.status).toBe(400);
    expect(lastAudit(db)).toMatchObject({ action: 'sign_in', outcome: 'PERMISSION_DENIED' });
    expect(JSON.parse(String(lastAudit(db).detail))).toEqual({ message: reason });
    expect(browser.cookies.has('signoff_session')).toBe(false);
    expect((await browser.request(base)).status).toBe(401);
  });

  it('refuses a verified email that has no role, and an unverified email that has one', async () => {
    let browser = await open();
    provider.user = { email: 'mallory@example.com', email_verified: true, name: 'Mallory' };
    let response = await browser.request((await throughProvider(browser)).href);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('mallory@example.com has no role on this desk');
    expect(lastAudit(db)).toMatchObject({
      actor: 'mallory@example.com',
      action: 'sign_in',
      outcome: 'PERMISSION_DENIED',
    });
    expect(browser.cookies.has('signoff_session')).toBe(false);

    browser = await open();
    provider.user = { email: 'ada@example.com', email_verified: false, name: 'Ada' };
    response = await browser.request((await throughProvider(browser)).href);
    expect(response.status).toBe(400);
    expect(JSON.parse(String(lastAudit(db).detail))).toEqual({ message: 'email_not_verified' });
  });
});
