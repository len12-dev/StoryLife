import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

// Refuses targets on private/internal networks (SSRF protection).
export function isPrivate(ip) {
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

const err = (msg, statusCode) => Object.assign(new Error(msg), { statusCode });

export async function checkTarget(raw) {
  let url;
  try { url = new URL(raw); } catch { throw err('Invalid target URL', 400); }
  if (url.protocol !== 'https:') throw err('Only https targets are allowed', 400);
  const addrs = await lookup(url.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw err('Target not allowed', 403);
  return url;
}

export const FORWARD_REQ = ['authorization', 'content-type', 'depth', 'destination', 'overwrite', 'range'];
export const FORWARD_RES = ['content-type', 'content-length', 'etag', 'last-modified', 'content-range'];
