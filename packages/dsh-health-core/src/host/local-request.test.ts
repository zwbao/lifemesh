import type { IncomingMessage } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLocalRequest } from './local-request.ts';
import { requestRejection } from './routes.ts';

const runtime = () => {
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
  vi.stubGlobal('process', Object.assign(Object.create(process), {
    argv: ['electron', '/app/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'],
    connected: true,
  }));
};
const ctx = { connection: { admit: () => ({ rejection: 401 }) } } as unknown as Context;
function request(peer?: object) {
  const request = { socket: { remoteAddress: '127.0.0.1' } } as IncomingMessage;
  const headers = new Headers({ host: '127.0.0.1:5050', cookie: 'session=fixture', 'sec-fetch-mode': 'cors' });
  requestRejection(ctx, request, peer);
  return { request, headers, method: 'POST' as const };
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe('Local admission after the DSH fence', () => {
  it('does not allow forwarded-style desktop requests on Web', () => {
    const r = request({});
    expect(isLocalRequest(r)).toBe(false);
    r.headers.set('sec-fetch-site','same-origin');
    expect(isLocalRequest(r)).toBe(false);
    r.headers.set('origin','http://127.0.0.1:5050');
    expect(isLocalRequest(r)).toBe(true);
  });
  it('admits the specific request with a live desktop peer and no Origin or Sec-Fetch-Site', () => {
    runtime();
    const r=request({});
    expect(isLocalRequest(r)).toBe(true);
    expect(isLocalRequest(request())).toBe(false);
    expect(isLocalRequest({ ...r, request: request().request })).toBe(false);
    expect(isLocalRequest({ ...r, request: { socket: {remoteAddress:'10.0.0.3'} } as IncomingMessage })).toBe(false);
  });
  it('does not ignore conflicting headers or a missing credential', () => {
    runtime();
    for (const [key,value] of Object.entries({
      'forwarded':'for=10.0.0.1','via':'any','x-forwarded-for':'127.0.0.1', cookie:'',
      'sec-fetch-site':'cross-site', origin:'null', referer:'https://example.invalid/',
      authorization:'Bearer ignored', host:'example.invalid', 'sec-fetch-mode':'no-cors',
    })) {
      const r=request({});
      r.headers.set(key,value);
      expect(isLocalRequest(r),key).toBe(false);
    }
  });
});

