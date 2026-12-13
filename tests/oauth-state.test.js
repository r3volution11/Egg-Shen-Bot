/**
 * The event request form's Discord login state (src/utils/oauthState.js)
 * and the callback that reads it (src/api/server.js).
 *
 * Found 2026-12-13 in Shudder's error log: a member's callback link,
 * replayed 10 seconds after their real login with every letter and digit
 * scrambled, crashed the callback (a 500 and a stack trace). And because
 * the state was the same string for every login, with nothing tying it to
 * a browser, a callback link from someone else's login would have logged a
 * member in as that someone else. What's asserted is what the browser gets
 * back and whether anyone is logged in.
 *
 * Run with: npm test -- tests/oauth-state.test.js
 */

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import request from 'supertest';
import { createOAuthState, readOAuthState, OAUTH_STATE_COOKIE } from '../src/utils/oauthState.js';
import { readSession, SESSION_COOKIE } from '../src/utils/sessionCookie.js';

// The callback request as Shudder's nginx logged it on 30 Nov 2026 (code
// left out): `iss` should be https://discord.com, and the state is the real
// Shudder state with its letters and digits randomised.
const SCRAMBLED_STATE = 'mGSKijBsMmqRPEARyrp1hqB9MeO2gcq6bqkuMmN3SvRSU0gUv0MvpgQqlfP3BqD0ZK4TJyGkYaTcRBxOBpvEPG2FT39hBX==';
const SCRAMBLED_ISS = 'kPmVQ://TITjAnY.Scm';
// The real state it came from: the same for every Shudder login, before
const OLD_SHUDDER_STATE = 'eyJndWlsZElkIjoiMzQ4OTI0NDM0Njc5MzMyODY0Iiwib3JpZ2luIjoiaHR0cHM6Ly9zaHVkZGVyZHJpdmVpbi5jb20ifQ==';

describe('createOAuthState / readOAuthState', () => {
  test('a login reads back from the browser that started it', () => {
    const { state, nonce } = createOAuthState({ guildId: '348924434679332864', origin: 'https://shudderdrivein.com' });
    expect(readOAuthState(state, nonce)).toEqual({ guildId: '348924434679332864', origin: 'https://shudderdrivein.com' });
  });

  test('every login gets its own nonce, and the state is safe in a URL as it is', () => {
    const a = createOAuthState({ guildId: 'g', origin: 'https://example.com' });
    const b = createOAuthState({ guildId: 'g', origin: 'https://example.com' });
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.state).not.toBe(b.state);
    expect(a.state).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('another browser\'s nonce, or none, reads as no login', () => {
    const mine = createOAuthState({ guildId: 'g', origin: 'https://example.com' });
    const theirs = createOAuthState({ guildId: 'g', origin: 'https://example.com' });
    expect(readOAuthState(mine.state, theirs.nonce)).toBeNull();
    expect(readOAuthState(mine.state, undefined)).toBeNull();
    expect(readOAuthState(mine.state, '')).toBeNull();
  });

  test('the scrambled replay from the log, and the old nonce-less state, read as no login', () => {
    expect(readOAuthState(SCRAMBLED_STATE, 'anything')).toBeNull();
    expect(readOAuthState(OLD_SHUDDER_STATE, 'anything')).toBeNull();
  });

  test('anything that isn\'t a state reads as no login, never throws', () => {
    const enc = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
    for (const bad of [undefined, null, '', 42, ['a'], enc('null'), enc('123'), enc('"text"'), enc({ nonce: 'n' }),
      enc({ guildId: '', nonce: 'n' }), enc({ guildId: 'g' }), enc({ guildId: 'g', nonce: 5 })]) {
      expect(readOAuthState(bad, 'n')).toBeNull();
    }
  });

  test('an origin that is more than an origin is refused', () => {
    // It becomes the redirect target after login, so only scheme://host
    const enc = (o) => Buffer.from(JSON.stringify({ guildId: 'g', origin: o, nonce: 'n' })).toString('base64url');
    expect(readOAuthState(enc('https://example.com'), 'n')).toEqual({ guildId: 'g', origin: 'https://example.com' });
    expect(readOAuthState(enc(null), 'n')).toEqual({ guildId: 'g', origin: null });
    for (const o of ['javascript:alert(1)', 'https://example.com/path', 'https://example.com?x=1', '//example.com', 'https://a b.com', 7]) {
      expect(readOAuthState(enc(o), 'n')).toBeNull();
    }
  });
});

describe('the login routes', () => {
  let app;
  let errorSpy;
  let warnSpy;
  const originalFetch = global.fetch;

  beforeEach(async () => {
    const guild = { id: 'guild-1', name: 'Test Guild', members: { fetch: jest.fn().mockResolvedValue({ id: 'user-1' }) } };
    const client = { user: { tag: 'TestBot#1234' }, guilds: { cache: new Map([['guild-1', guild]]) }, channels: { fetch: jest.fn() } };
    const { createApiServer } = await import('../src/api/server.js');
    app = createApiServer(client);
    global.fetch = jest.fn((url) => {
      if (url === 'https://discord.com/api/oauth2/token') return Promise.resolve({ ok: true, json: async () => ({ access_token: 'fake-token' }) });
      if (url === 'https://discord.com/api/users/@me') return Promise.resolve({ ok: true, json: async () => ({ id: 'user-1', username: 'tester', discriminator: '0', avatar: null }) });
      throw new Error(`Unexpected fetch to ${url}`);
    });
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  /** The form's Log in button: the state for Discord, and the browser's cookie */
  async function startLogin(host = 'shudderdrivein.com', { proto = 'https' } = {}) {
    const response = await request(app).get('/api/auth/discord?guildId=guild-1').set('Host', host).set('X-Forwarded-Proto', proto);
    const setCookie = response.headers['set-cookie'].find(c => c.startsWith(`${OAUTH_STATE_COOKIE}=`));
    return {
      state: new URL(response.headers.location).searchParams.get('state'),
      cookie: setCookie.split(';')[0],
      setCookie,
    };
  }

  /** Whoever the response logs this browser in as, or null */
  function loggedInAs(response) {
    const cookie = (response.headers['set-cookie'] || []).find(c => c.startsWith(`${SESSION_COOKIE}=`));
    return cookie ? readSession(decodeURIComponent(cookie.split(';')[0].split('=')[1]))?.userId ?? null : null;
  }
  const tokenExchanges = () => global.fetch.mock.calls.filter(([url]) => url === 'https://discord.com/api/oauth2/token').length;

  test('the login cookie is httpOnly, Lax, sent only to the login routes, and gone in 10 minutes', async () => {
    const { setCookie } = await startLogin();
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\/api\/auth\/discord(;|$)/);
    expect(setCookie).toMatch(/Max-Age=600/);
  });

  test('over https both login cookies are Secure, with no NODE_ENV needed', async () => {
    // Shudder runs with no NODE_ENV (plain `pm2 start src/index.js`), and
    // Secure used to follow NODE_ENV alone. The suite runs as NODE_ENV=test.
    expect(process.env.NODE_ENV).not.toBe('production');
    const { state, cookie, setCookie } = await startLogin();
    expect(setCookie).toMatch(/;\s*Secure/i);

    const response = await request(app)
      .get(`/api/auth/discord/callback?code=real-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', cookie)
      .set('X-Forwarded-Proto', 'https');
    const session = response.headers['set-cookie'].find(c => c.startsWith(`${SESSION_COOKIE}=`));
    expect(session).toMatch(/;\s*Secure/i);
    expect(session).toMatch(/HttpOnly/i);
  });

  test('over plain http (localhost, a self-hosted test box) they still work: no Secure', async () => {
    const { setCookie } = await startLogin('localhost:3000', { proto: 'http' });
    expect(setCookie).not.toMatch(/;\s*Secure/i);
  });

  test('a real login: back to the form, logged in, and the one-time cookie cleared', async () => {
    const { state, cookie } = await startLogin();
    const response = await request(app).get(`/api/auth/discord/callback?code=real-code&state=${encodeURIComponent(state)}`).set('Cookie', cookie);

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://shudderdrivein.com?guildId=guild-1&auth=success');
    expect(loggedInAs(response)).toBe('user-1');
    expect(response.headers['set-cookie'].some(c => /^oauth_state=;.*Expires=Thu, 01 Jan 1970/.test(c))).toBe(true);
  });

  test('the scrambled replay from Shudder\'s log: a "log in again" page, not a 500 and a stack trace', async () => {
    const response = await request(app)
      .get(`/api/auth/discord/callback?code=scrambled-code&iss=${encodeURIComponent(SCRAMBLED_ISS)}&state=${encodeURIComponent(SCRAMBLED_STATE)}`)
      .set('Host', 'shudderdrivein.com');

    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.text).toContain('This login link has expired');
    expect(response.text).toContain('<a href="/">Back to the form</a>');
    expect(loggedInAs(response)).toBeNull();
    expect(tokenExchanges()).toBe(0); // the scrambled code never goes to Discord
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls.flat().join(' ')).toContain('no login cookie');
  });

  test('someone else\'s callback link doesn\'t log a member in as them (login CSRF)', async () => {
    // The other person finishes a login of their own and stops at the
    // callback link, with their code and their state...
    const theirs = await startLogin();
    // ...while the member has started a login of their own in their browser
    const mine = await startLogin();
    const response = await request(app)
      .get(`/api/auth/discord/callback?code=their-code&state=${encodeURIComponent(theirs.state)}`)
      .set('Cookie', mine.cookie);

    expect(response.status).toBe(400);
    expect(loggedInAs(response)).toBeNull();
    expect(tokenExchanges()).toBe(0);
    expect(warnSpy.mock.calls.flat().join(' ')).toContain('nonce mismatch');
  });

  test('a link without the cookie (another browser, or over 10 minutes old) asks to log in again', async () => {
    const { state } = await startLogin();
    const response = await request(app).get(`/api/auth/discord/callback?code=real-code&state=${encodeURIComponent(state)}`);

    expect(response.status).toBe(400);
    expect(loggedInAs(response)).toBeNull();
  });

  test('cancelled on Discord\'s consent screen: back to the form, nobody logged in', async () => {
    const { state, cookie } = await startLogin();
    const response = await request(app).get(`/api/auth/discord/callback?error=access_denied&state=${encodeURIComponent(state)}`).set('Cookie', cookie);

    expect(response.status).toBe(302);
    expect(response.headers.location).toBe('https://shudderdrivein.com');
    expect(loggedInAs(response)).toBeNull();
    expect(tokenExchanges()).toBe(0);
  });
});
