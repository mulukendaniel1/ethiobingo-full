// The client address for the login rate limit (B3b corrections). No dependencies beyond node:net, so src/config.ts can use it.
//   socket address   always the default: what the server's socket reports (Bun: server.requestIP)
//   X-Forwarded-For  believed ONLY when the socket address is one of the configured trusted proxies (PHYSICAL_TRUSTED_PROXIES, exact
//                    addresses). Then the right-most entry that is not itself a trusted proxy is the client: entries to its left
//                    were written by the client and are never read. Any other caller's header is ignored.
// Normalised: an IPv4-mapped IPv6 address (::ffff:1.2.3.4) is IPv4; IPv6 is reduced to its /64 prefix for counting
// (rateKey), so rotating addresses inside one /64 gains nothing. Anything unparsable is null: the caller fails closed.
import { isIP } from 'node:net';

const MAX_XFF_LENGTH = 1024;

// One address in canonical form, or null. Brackets and IPv6 zone ids are refused; IPv4-mapped IPv6 becomes IPv4.
export function normalizeIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === '' || s.length > 64 || s.includes('%')) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return isIP(mapped[1]!) === 4 ? mapped[1]! : null;
  const kind = isIP(s);
  if (kind === 4) return s;
  if (kind === 6) return expandIpv6(s);
  return null;
}

// Full eight-group form, lower case: one spelling per address.
function expandIpv6(s: string): string | null {
  let head = s;
  let v4tail: number[] = [];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    v4tail = v4[1]!.split('.').map(Number);
    if (v4tail.some((n) => n > 255)) return null;
    head = s.slice(0, -v4[1]!.length) + `${((v4tail[0]! << 8) | v4tail[1]!).toString(16)}:${((v4tail[2]! << 8) | v4tail[3]!).toString(16)}`;
  }
  const [left, right] = head.includes('::') ? head.split('::') : [head, undefined];
  const l = left ? left.split(':') : [];
  const r = right ? right.split(':') : [];
  const missing = 8 - l.length - r.length;
  const groups = right === undefined ? l : [...l, ...Array<string>(Math.max(0, missing)).fill('0'), ...r];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0')).join(':');
}

// What the limiter counts: IPv4 as is, IPv6 as its /64 prefix.
export function rateKey(ip: string): string {
  return ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::/64` : ip;
}

// The client address of one request, or null when it cannot be known (the caller answers 503).
export function clientAddress(socketAddress: string | null | undefined, forwardedFor: string | null, trustedProxies: readonly string[]): string | null {
  const peer = normalizeIp(socketAddress);
  if (peer === null) return null;
  if (!trustedProxies.includes(peer)) return peer; // the default: the socket address, the header ignored
  if (forwardedFor === null || forwardedFor.length > MAX_XFF_LENGTH) return null;
  const hops = forwardedFor.split(',').map((h) => h.trim());
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIp(hops[i]);
    if (ip === null) return null; // a malformed hop the proxy passed on: not guessable, fail closed
    if (!trustedProxies.includes(ip)) return ip;
  }
  return null; // only trusted proxies: no client address
}
