/**
 * The event request form's Discord login `state`: which server and which of
 * the bot's domains the login started on, plus a one-time value tied to the
 * browser that started it.
 *
 * It used to be bare base64 JSON of { guildId, origin }, the same string for
 * every login to a server, with nothing tying it to a browser (found
 * 2026-12-13). Two things followed:
 *  - Login CSRF: anyone could finish a login with their own Discord account,
 *    then send a member the callback link with their own code. The member's
 *    browser would be logged into the form as that other account.
 *  - Anything that wasn't a state crashed the callback: a security tool
 *    replaying a member's callback link with its values scrambled got a 500
 *    and a stack trace in the error log (twice, in Shudder's logs).
 *
 * Now the login start puts a random nonce in the state and in a short-lived
 * cookie, and the callback accepts the state only from the browser holding
 * that cookie. Anything else reads as null, which the callback answers with
 * a "start again" page.
 */

import crypto from 'crypto';

export const OAUTH_STATE_COOKIE = 'oauth_state';
/** Long enough to read Discord's consent screen and log in there first */
export const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;
/** Sent only to the login routes, /api/auth/discord and its /callback */
export const OAUTH_STATE_COOKIE_PATH = '/api/auth/discord';

/**
 * A new login's state and the nonce for its cookie.
 * @param {{guildId: string, origin: string|null}} login
 * @returns {{state: string, nonce: string}} state is base64url, safe in a URL
 */
export function createOAuthState({ guildId, origin }) {
  const nonce = crypto.randomBytes(16).toString('base64url');
  const state = Buffer.from(JSON.stringify({ guildId, origin, nonce })).toString('base64url');
  return { state, nonce };
}

/** An http(s) origin and nothing more: no path, query or whitespace */
const ORIGIN = /^https?:\/\/[^/?#\s]+$/;

/**
 * The login a callback's state belongs to, or null if this browser didn't
 * start it: no state, no cookie (expired, or another browser), a nonce that
 * doesn't match, or not a state at all.
 * @param {unknown} state - the callback's `state` query value
 * @param {unknown} nonce - the browser's OAUTH_STATE_COOKIE
 * @returns {{guildId: string, origin: string|null} | null}
 */
export function readOAuthState(state, nonce) {
  if (typeof state !== 'string' || !state || typeof nonce !== 'string' || !nonce) return null;
  let login;
  try {
    // base64url decoding also reads plain base64, so a + or / survives
    login = JSON.parse(Buffer.from(state, 'base64url').toString());
  } catch {
    return null;
  }
  if (!login || typeof login !== 'object') return null;
  if (typeof login.guildId !== 'string' || !login.guildId || typeof login.nonce !== 'string') return null;
  if (login.origin != null && !(typeof login.origin === 'string' && ORIGIN.test(login.origin))) return null;
  const given = Buffer.from(login.nonce);
  const expected = Buffer.from(nonce);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return { guildId: login.guildId, origin: login.origin || null };
}
