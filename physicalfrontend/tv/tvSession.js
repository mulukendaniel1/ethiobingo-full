// @ts-check
// Where the TV window finds the operator session (Stage 4K-b; connected for the local full-system test, stage S2).
// The TV is an extended screen of the operator's laptop: a second window of the same browser, opened by the dashboard with
// window.open on the dashboard's own origin. It uses the dashboard's operator session and never has a credential of its own: no
// pairing, no TV token. The token lives in the dashboard's memory only; the dashboard shows it to the window it opened through one
// read-only getter on its own window:
//   window.physicalTvSession = Object.freeze({ token: () => <the token in the dashboard's memory, or null> })
// token is read once, checked to be a function and then called on its own (no `this`), so it must not depend on `this`.
// readOperatorToken() asks that getter on every call and keeps nothing. It writes nothing anywhere: not to the opener, not to
// storage, a cookie or a URL, and it sends no message. tvStream.js calls it on every connect, and every 5 s while it has no
// token or a refused one, so a sign-in, a sign-out or another account on the dashboard reaches the TV by itself.
// No session (null): no opener (the TV was opened directly), the opener is closed, belongs to another origin (reading it throws),
// defines no getter, the getter throws, or it returns anything but a bearer token.

export const TOKEN_MAX_LENGTH = 8192;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/; // RFC 6750 b64token: nothing that could change the Authorization header

/**
 * @param {{ readonly opener?: unknown } | undefined} [win]  the TV window; a fake one in the tests
 * @returns {string | null} the operator's bearer token, or null when there is no session
 */
export function readOperatorToken(win = globalThis.window) {
  try {
    const src = /** @type {{ readonly closed?: unknown, readonly physicalTvSession?: unknown } | null | undefined} */ (win?.opener);
    if (typeof src !== 'object' || src === null || src.closed === true) return null;
    const session = /** @type {{ readonly token?: unknown } | null | undefined} */ (src.physicalTvSession);
    if (typeof session !== 'object' || session === null) return null;
    const getToken = session.token; // read once: what is checked is what is called
    if (typeof getToken !== 'function') return null;
    const t = getToken(); // called on its own, without the session object as `this`
    return typeof t === 'string' && t.length <= TOKEN_MAX_LENGTH && BEARER_TOKEN.test(t) ? t : null;
  } catch {
    return null;
  }
}
