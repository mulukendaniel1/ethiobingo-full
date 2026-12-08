// B3 test tokens: the fingerprint a token is revoked under, and the kinds of token logout must refuse before anything is written.
import { tokenFingerprint } from '../../src/auth/bearer.ts';
import { makeRawToken, makeToken } from './authFixtures.ts';

// The fingerprint physical_session_revocations stores for this token: the same function the authenticator and withSession use.
export const fpOf = (token: string): string => tokenFingerprint(token);

// Tokens refused locally (no admin API call, no database row): [label, Authorization header value or null for no header].
export function locallyRefused(): Array<[string, string | null]> {
  return [
    ['no header', null],
    ['not a Bearer header', `Basic ${Buffer.from('a:b').toString('base64')}`],
    ['an empty Bearer header', 'Bearer '],
    ['not a JWT', 'Bearer not-a-jwt'],
    ['an unsigned JWT', `Bearer ${makeRawToken({ alg: 'none', typ: 'JWT' }, { id: 'x', exp: Date.now() / 1000 + 3600 })}`],
    ['an expired JWT', `Bearer ${makeToken({ expMs: Date.now() - 1000 })}`],
  ];
}
