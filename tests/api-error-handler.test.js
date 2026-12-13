/**
 * The web server's last-resort error handler (apiErrorHandler in
 * src/api/server.js): whatever goes wrong, a visitor gets the status and
 * its standard text, never the error.
 *
 * Found 2026-12-13: Shudder's bot runs with no NODE_ENV, and Express's own
 * handler sends the stack trace whenever NODE_ENV isn't 'production'. A
 * malformed JSON body to /api/event-request came back with the bot's file
 * paths and library internals. The suite runs as NODE_ENV=test, which is
 * exactly the condition under which Express would leak.
 *
 * Run with: npm test -- tests/api-error-handler.test.js
 */

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import request from 'supertest';
import { createApiServer, apiErrorHandler } from '../src/api/server.js';

/** What a leaked stack trace would contain */
const INTERNALS = /SyntaxError|node_modules|at JSON\.parse|\/src\/|<pre>/;

describe('errors reach a visitor as a status, never the stack', () => {
  let app;

  beforeEach(() => {
    const client = { user: { tag: 'TestBot#1234' }, guilds: { cache: new Map() }, channels: { fetch: jest.fn() } };
    app = createApiServer(client);
  });

  test('the malformed body that leaked on Shudder: 400 Bad Request, nothing else', async () => {
    expect(process.env.NODE_ENV).not.toBe('production');
    const response = await request(app)
      .post('/api/event-request')
      .set('Content-Type', 'application/json')
      .send('{"bad json');

    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.body).toEqual({ error: 'Bad Request' });
    expect(response.text).not.toMatch(INTERNALS);
  });

  test('a body over the size limit: 413, nothing else', async () => {
    const response = await request(app)
      .post('/api/event-request')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ title: 'x'.repeat(200 * 1024) }));

    expect(response.status).toBe(413);
    expect(response.body).toEqual({ error: 'Payload Too Large' });
    expect(response.text).not.toMatch(INTERNALS);
  });
});

describe('apiErrorHandler', () => {
  let errorSpy;
  const fakeRes = () => {
    const res = { headersSent: false };
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };
  const req = { method: 'POST', path: '/api/event-request' };

  beforeEach(() => { errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  test('a route that threw: 500, and the error logged in full for us', () => {
    const res = fakeRes();
    const boom = new Error('cannot read properties of undefined');
    apiErrorHandler(boom, req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Internal Server Error' });
    expect(errorSpy).toHaveBeenCalledWith('[API] Unhandled error on POST /api/event-request:', boom);
  });

  test('a client mistake keeps its status and isn\'t logged (mostly scanners)', () => {
    const res = fakeRes();
    apiErrorHandler(Object.assign(new Error('nope'), { status: 403 }), req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Forbidden' });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('a status that isn\'t an HTTP error reads as 500', () => {
    for (const status of [200, 302, 'teapot', 999]) {
      const res = fakeRes();
      apiErrorHandler(Object.assign(new Error('odd'), { status }), req, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(500);
    }
  });

  test('a response already under way is handed on, not answered twice', () => {
    const res = fakeRes();
    res.headersSent = true;
    const next = jest.fn();
    const err = Object.assign(new Error('mid-stream'), { status: 500 });
    apiErrorHandler(err, req, res, next);

    expect(next).toHaveBeenCalledWith(err);
    expect(res.status).not.toHaveBeenCalled();
  });
});
