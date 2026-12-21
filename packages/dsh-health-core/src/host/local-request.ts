import { isIPv4 } from 'node:net';
import { HttpError, type JsonRouteRequest } from './routes.ts';

function loopback(address?: string) {
  if (address === '::1' || address === '[::1]') return true;
  const ip = address?.replace(/^::ffff:/i, '') ?? '';
  return isIPv4(ip) && ip.startsWith('127.');
}

// Desktop 0.3 removes Origin, Cookie, Host and Sec-Fetch-Site, then
// supplies its own authenticated cookie on the loopback hop. Bind the extra
// admission to the actual request object from DSH rather than a client flag.
const desktopRequests = new WeakSet<object>();
export function bindDesktopPeer(request: object): void {
  if (process.connected === true && process.env.ELECTRON_RUN_AS_NODE === '1'
    && /\/@deepseek-ai\/dsh-desktop-host\/lib\/index\.js$/.test((process.argv[1] ?? '').replaceAll('\\', '/'))) {
    desktopRequests.add(request);
  }
}

/** Additional constraint after the host's authenticated connection check.
 * Both DSH adapters pass the underlying IncomingMessage. A forwarded client
 * address is never evidence of an on-device connection. */
export function isLocalRequest(req: Pick<JsonRouteRequest, 'request' | 'method' | 'headers'>): boolean {
  if (!loopback(req.request?.socket?.remoteAddress)) return false;
  const headers = req.headers;
  if (!headers ||
      [...headers.keys()].some(key => /^(?:forwarded|via|x-forwarded-.+|x-real-ip|cf-connecting-ip|true-client-ip)$/i.test(key))) return false;
  const host = headers.get('host')?.toLowerCase();
  const origin = headers.get('origin');
  if (!host) return false;
  try {
    const local = new URL('http://' + host);
    if (local.host !== host || (local.hostname !== 'localhost' && !loopback(local.hostname))) return false;
    if (!headers.has('sec-fetch-site') && origin === null && desktopRequests.has(req.request)) {
      return local.hostname === '127.0.0.1' && Boolean(local.port) && Boolean(headers.get('cookie'))
        && !headers.has('authorization') && headers.get('sec-fetch-mode') === 'cors'
        && (!headers.has('referer') || headers.get('referer')?.startsWith('dsh-app://app/') === true);
    }
    if (headers.get('sec-fetch-site') !== 'same-origin') return false;
    if (origin === null) return req.method === 'GET' || req.method === 'HEAD';
    return origin === 'http://' + host || origin === 'https://' + host;
  } catch {
    return false;
  }
}

export function requireLocalRequest(req: JsonRouteRequest): void {
  if (!isLocalRequest(req)) throw new HttpError(403, '请在本机打开 LifeMesh 后重试。', 'local_request_required');
}
