// Stage 4K-b source rules for the TV page: read only by construction (GET /tv/events only, no write methods, no forms or inputs,
// exactly one button); nothing is written as HTML; no eval or inline code; a Content-Security-Policy that allows only this page's
// own files and the API origin; no storage writes, no logging, no credential in a URL; no external resource; and the
// operator session is read in tvSession.js alone, from the getter of the dashboard window that opened the TV (stage S2): read only,
// nothing kept, nothing written to the opener, no message, no other window API.
// Number sound: one audio element, created in tv.js; files only from ../sounds/ (media-src 'self'), chosen by tvAudio.js from the
// board columns; no autoplay attribute and no <audio> markup; the unlock hint is text, not a second button. P5-I: the win sound is
// the one WIN_SOUND file named in tvAudio.js; the winners line (#winners) shows only the confirmed cartela numbers, as text.
// S4-TV-UI-1 (redesign): the new panels are display only and every new figure is derived from the model's view and written as
// text; the same imports, listeners and timer as before; the board is laid out as five vertical columns, the overlays keep
// their reserved places, the hidden, stale, idle and fullscreen rules are kept, and motion is off under prefers-reduced-motion.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(DIR, f), 'utf8');
const JS = readdirSync(DIR).filter((f) => f.endsWith('.js'));
const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
const html = read('index.html');

describe('TV page source rules', () => {
  test('the page files are exactly these', () => {
    assert.deepEqual(readdirSync(DIR).filter((f) => !f.startsWith('.')).sort(), ['index.html', 'test', 'tsconfig.json', 'tv.css', 'tv.js', 'tvAudio.js', 'tvModel.js', 'tvSession.js', 'tvStream.js']);
  });

  test('read only: one fetch, GET, to /tv/events; no other network API and no write method', () => {
    const all = JS.map(code).join('\n');
    assert.equal((all.match(/\bfetch\b/g) ?? []).length, 1, 'the default of fetchImpl only');
    assert.match(code('tvStream.js'), /method: 'GET'/);
    assert.match(code('tv.js'), /`\$\{apiBase\}\/tv\/events`/);
    assert.equal((all.match(/\/tv\/events/g) ?? []).length, 1);
    assert.doesNotMatch(all, /\b(POST|PUT|PATCH|DELETE)\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.sendBeacon|import\(/);
  });

  test('no forms, no inputs, exactly one button (Full screen), no inline handlers or inline code', () => {
    assert.doesNotMatch(html, /<form|<input|<textarea|<select|contenteditable|<iframe|<object|<embed/i);
    assert.deepEqual(html.match(/<button[^>]*>[^<]*<\/button>/g), ['<button type="button" class="fullscreen" id="fullscreen">Full screen</button>']);
    assert.doesNotMatch(html, /\son[a-z]+=/i);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, 'no inline script');
    assert.doesNotMatch(html, /<style|style=/i, 'no inline style');
    const all = JS.map(code).join('\n');
    assert.doesNotMatch(all, /createElement\(['"](form|input|button|textarea|select|a|iframe|script)['"]\)/);
  });

  test('text only: no HTML writing, no eval', () => {
    for (const f of JS) {
      assert.doesNotMatch(code(f), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setTimeout\(['"`]|DOMParser|createContextualFragment/, f);
    }
    assert.match(code('tv.js'), /textContent/);
  });

  test('Content-Security-Policy: own files only, the API origin for connect, no base, no forms; it matches physical-api-base', () => {
    const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
    const parts = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
    assert.deepEqual(parts, {
      'default-src': "'none'", 'script-src': "'self'", 'style-src': "'self'", 'img-src': "'self'", 'media-src': "'self'",
      'connect-src': 'http://localhost:4100', 'base-uri': "'none'", 'form-action': "'none'",
    });
    assert.equal(html.match(/name="physical-api-base" content="([^"]+)"/)?.[1], parts['connect-src']);
    assert.match(html, /name="referrer" content="no-referrer"/);
  });

  test('no external resource: scripts, styles, fonts and images come from this folder only', () => {
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) assert.match(m[1], /^\.\/[a-z]+\.(js|css)$/i, m[1]);
    assert.doesNotMatch(read('tv.css'), /@import|url\(|https?:/);
    for (const f of JS) assert.doesNotMatch(code(f).replace(/http:\/\/localhost:4100/g, ''), /https?:\/\//, f);
  });

  test('no storage writes, no cookies, no logging, no credential in a URL', () => {
    for (const f of JS) {
      const c = code(f);
      assert.doesNotMatch(c, /localStorage|sessionStorage|indexedDB|document\.cookie|caches\.|console\.|postMessage|location\.(href|search|hash)|URLSearchParams/, f);
    }
    assert.match(code('tvStream.js'), /Authorization: `Bearer \$\{token\}`/);
    assert.match(code('tvStream.js'), /credentials: 'omit'/);
  });

  test('number sound: one audio element, files from ../sounds/ only, chosen by the board columns; a text hint, not a button', () => {
    const all = JS.map(code).join('\n');
    assert.equal((all.match(/new Audio\(/g) ?? []).length, 1, 'one audio element');
    assert.match(code('tv.js'), /const audio = new Audio\(\);/);
    assert.doesNotMatch(html, /<audio|<video|autoplay/i);
    const WIN = "export const WIN_SOUND = 'bingowin.mp3';";
    assert.equal(all.split(WIN).length - 1, 1, 'P5-I: the win sound is named once, as WIN_SOUND in tvAudio.js');
    assert.ok(code('tvAudio.js').includes(WIN));
    assert.doesNotMatch(all.replace(WIN, ''), /\.autoplay|\bloop\b|bingowin/, 'no autoplay or loop flag; the win sound by its constant only');
    assert.equal((all.match(/\.\.\/sounds\//g) ?? []).length, 1, 'the sound folder is named once');
    assert.match(code('tvAudio.js'), /export const SOUND_BASE = '\.\.\/sounds\/';/);
    assert.match(code('tvAudio.js'), /COLUMNS\[Math\.floor\(\(n - 1\) \/ 15\)\]\?\.\[0\]\}\$\{n\}\.mp3/);
    assert.doesNotMatch(all.replace(/\$\{n\}\.mp3/, '').replace(WIN, ''), /\.mp3/, 'no file name written by hand');
    assert.match(html, /<p class="sound-hint" id="sound-hint" aria-live="polite"><\/p>/);
    assert.match(code('tv.js'), /announcer\.apply\(audioAction\(before, state, msg\)\)/);
  });

  test('the operator session is read in tvSession.js alone, only from the opener getter, read only', async () => {
    for (const f of JS.filter((x) => x !== 'tvSession.js')) {
      assert.doesNotMatch(code(f), /readOperatorToken\(|token\s*=\s*['"]/, f);
      assert.doesNotMatch(code(f), /\bopener\b|physicalTvSession/, `${f}: only tvSession.js looks at the opener`);
    }
    assert.match(code('tv.js'), /readToken: readOperatorToken/);
    const session = code('tvSession.js');
    // the one path to the token: window.opener -> physicalTvSession -> token()
    assert.equal((session.match(/\bopener\b/g) ?? []).length, 1, 'opener is read once');
    assert.match(session, /\(win\?\.opener\)/);
    assert.match(session, /src\.physicalTvSession/);
    assert.equal((session.match(/\.token\b/g) ?? []).length, 1, 'the getter is read once');
    assert.match(session, /const getToken = session\.token;/);
    assert.match(session, /typeof getToken !== 'function'/);
    assert.match(session, /const t = getToken\(\);/);
    // read only: no assignment, definition or deletion on anything, and no other window API
    assert.doesNotMatch(session, /(?<!\bconst\s+)\b(opener|src|session|physicalTvSession)(\??\.[A-Za-z_$]+)*\s*(=(?!=)|\+=|-=)|Object\.(assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\.|delete\s/);
    assert.doesNotMatch(session, /window\.open\(|\.focus\(|\.close\(|location|document|addEventListener|setTimeout|setInterval|BroadcastChannel|MessageChannel|onmessage/);
    assert.doesNotMatch(session, /\b(let|var)\b/, 'nothing kept between calls');
    const { readOperatorToken } = await import('../tvSession.js');
    assert.equal(readOperatorToken(), null, 'no window (Node): no session');
  });

  test('the screen shows no operator data: no sales, prices, players, operator or audit fields are named in the page', () => {
    // the public round status; P5-I: the confirmed winners' words and the highest cartela number, in tvModel.js only
    const p5i = (f) => (f === 'tvModel.js' ? code(f).replace(/`Winning cartelas? \$\{/g, '`<winners> ${').replace(/\bCARTELA_MAX\b/g, '<max>') : code(f));
    const all = (JS.map(p5i).join('\n') + html).replace("'Selling cartelas'", "'<status>'");
    assert.doesNotMatch(all, /soldCount|sales|price|santim|player|cartela|salt|commitment|ballOrder|cancelReason|reason|operator(Id|Name)|actor|audit|hash|pin\b/i);
  });

  test('S4-TV-UI-1 markup: one target per figure, display-only panels, nothing interactive but the one button', () => {
    for (const id of ['tv', 'status', 'winners', 'current', 'current-letter', 'current-number', 'count', 'previous-call', 'board', 'letter-counts', 'remaining', 'previous', 'banner', 'sound-hint', 'fullscreen']) { // P5-I: winners
      assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length, 1, id);
    }
    assert.doesNotMatch(html, /tabindex|role="button"|<a\s|<details|<dialog|<summary|draggable|accesskey|<img|<svg|<canvas/i);
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
    assert.match(html, /<main class="tv" id="tv" data-status="none">/);
    assert.match(html, /<div class="banner" id="banner" hidden><\/div>/);
  });

  test('S4-TV-UI-1 ids: no id appears twice, every id tv.js looks up exists once, tv.js writes no id, each figure in its panel', () => {
    const ids = [...html.matchAll(/\sid\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]);
    const seen = new Set();
    const duplicates = ids.filter((id) => (seen.has(id) ? true : (seen.add(id), false)));
    assert.deepEqual(duplicates, [], 'duplicate ids in index.html');
    assert.equal(ids.length, 15); // P5-I: #winners
    const lookedUp = [...code('tv.js').matchAll(/\bel\('([^']+)'\)/g)].map((m) => m[1]);
    assert.equal(lookedUp.length, 15, 'every id of the page; #current since the ball colours; #winners since P5-I');
    for (const id of lookedUp) assert.equal(ids.filter((x) => x === id).length, 1, `tv.js looks up #${id}`);
    assert.deepEqual(lookedUp.filter((id, i) => lookedUp.indexOf(id) !== i), [], 'tv.js looks up each id once');
    assert.doesNotMatch(code('tv.js'), /\.id\s*=|setAttribute\(\s*['"]id['"]/, 'tv.js never creates or changes an id');
    // where each figure lives: the section that opens before it is the one it belongs to
    const sectionOf = (id) => {
      const at = html.indexOf(`id="${id}"`);
      const open = [...html.slice(0, at).matchAll(/<(section|header) class="([a-z]+)"/g)].at(-1);
      return open?.[2];
    };
    assert.deepEqual(['count', 'previous-call', 'current'].map(sectionOf), ['side', 'side', 'side'], 'total calls and previous call: left panel');
    assert.deepEqual(['letter-counts', 'remaining'].map(sectionOf), ['info', 'info'], 'per-letter counts and remaining: right panel');
    assert.equal(sectionOf('previous'), 'recent', 'previous five: bottom strip');
    assert.match(html, /<dd class="count" id="count">0<\/dd>/);
    assert.match(html, /<section class="recent" aria-label="Previous five">\s*<h2 class="previous-title">Previous five<\/h2>\s*<ol class="previous" id="previous"><\/ol>\s*<\/section>/);
  });

  test('S4-TV-UI-1 rendering: the new figures come from the model view only, as text; no new import, listener or timer', () => {
    const c = code('tv.js');
    assert.match(c, /const BALLS = COLUMNS\.length \* 15;/);
    assert.match(c, /countEl\.textContent = String\(v\.count\);/);
    assert.match(c, /remainingEl\.textContent = String\(BALLS - v\.count\);/);
    assert.match(c, /previousCallEl\.textContent = v\.previous\[0\]\?\.label \?\? '–';/);
    assert.match(c, /for \(const n of v\.drawn\) if \(n >= first && n < first \+ 15\) k \+= 1;/);
    assert.match(c, /count\.textContent = String\(k\);/);
    assert.match(c, /winnersEl\.hidden = v\.winners\.length === 0;/, 'P5-I: shown only with confirmed winners');
    assert.match(c, /winnersEl\.textContent = v\.winnerLine;/, 'P5-I: as text, from the model view');
    assert.match(html, /<p class="winners" id="winners" aria-live="assertive" hidden><\/p>/, 'P5-I: hidden until a confirmation');
    assert.deepEqual(c.match(/^import .*$/gm), [
      "import { audioAction, createAnnouncer } from './tvAudio.js';",
      "import { COLUMNS, apply, initialState, view } from './tvModel.js';",
      "import { createTvStream } from './tvStream.js';",
      "import { readOperatorToken } from './tvSession.js';",
    ]);
    assert.equal((c.match(/addEventListener\(/g) ?? []).length, 7, 'sound unlock x2, Full screen, F key, fullscreenchange, mousemove, visibilitychange');
    assert.equal((c.match(/setTimeout\(|setInterval\(|requestAnimationFrame\(/g) ?? []).length, 1, 'the idle-cursor timer only');
    assert.doesNotMatch(c, /\.style\b|setAttribute\(|innerText/, 'no inline style and no attribute written from data');
  });

  test('S4-TV-UI-1 styles: five vertical columns, overlays in reserved places, kept state rules, reduced motion', () => {
    const css = read('tv.css');
    assert.match(css, /\.board \{[^}]*grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
    assert.match(css, /\.row \{[^}]*grid-template-rows: [^;]*repeat\(15, minmax\(0, 1fr\)\)/);
    assert.match(css, /grid-template-areas: "top top top" "side board info" "\. recent \."/);
    assert.match(css, /\.banner \{[^}]*left: calc\(var\(--pad-x\) \+ var\(--side-w\) \+ var\(--gap-x\)\); right: calc\(var\(--pad-x\) \+ var\(--info-w\) \+ var\(--gap-x\)\)/);
    assert.match(css, /\.sound-hint \{[^}]*left: var\(--pad-x\); bottom: var\(--pad-y\); width: var\(--side-w\); max-height: var\(--bottom-h\)/);
    assert.match(css, /button\.fullscreen \{[^}]*right: var\(--pad-x\); bottom: var\(--pad-y\); width: var\(--fs-w\); max-height: var\(--bottom-h\)/);
    assert.match(css, /\.banner\[hidden\] \{ display: none; \}/);
    assert.match(css, /\.sound-hint\[hidden\] \{ display: none; \}/);
    assert.match(css, /:fullscreen button\.fullscreen, body\.fullscreen button\.fullscreen \{ display: none; \}/);
    // tv.js puts the class fullscreen on <body> in full screen: a bare .fullscreen selector would hide or move the whole page
    assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /(^|[\s,}])\.fullscreen\b/m, 'the Full screen button is styled as button.fullscreen only');
    assert.match(css, /body\.idle \{ cursor: none; \}/);
    assert.match(css, /\.tv\.stale \{ opacity: \.45; \}/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.tv, \.cell \{ transition: none; \}\s*\}/);
    assert.match(css, /@media \(max-aspect-ratio: 4\/3\)/);
    assert.doesNotMatch(css, /@keyframes|animation/, 'no animation, so nothing flashes on the TV');
  });

  test('ball colours by letter: B blue, I pink, N red, G green, O orange, on every ball and letter', () => {
    const css = read('tv.css');
    const colours = { B: '#2f7bff', I: '#e8488f', N: '#e53935', G: '#22a447', O: '#f57c00' };
    for (const [letter, colour] of Object.entries(colours)) {
      assert.match(css, new RegExp(`\\[data-letter="${letter}"\\] \\{ --ball: ${colour};`), letter);
    }
    for (const rule of ['.current', '.lc-letter', '.letter', '.cell.latest', '.previous li']) {
      const body = css.match(new RegExp(`(?:^|\\n)${rule.replace(/\./g, '\\.')} \\{([^}]*)\\}`))?.[1] ?? '';
      assert.match(body, /var\(--ball\b/, `${rule} takes its colour from the letter`);
    }
    const c = code('tv.js');
    assert.match(c, /currentEl\.dataset\['letter'\] = v\.current\.label\.slice\(0, 1\)/, 'the current ball');
    assert.match(c, /delete currentEl\.dataset\['letter'\]/, 'no ball, no colour');
    assert.match(c, /li\.dataset\['letter'\] = b\.label\.slice\(0, 1\)/, 'the previous five');
    assert.match(c, /row\.dataset\['letter'\] = letter/, 'the board columns');
    assert.match(c, /item\.dataset\['letter'\] = letter/, 'calls by letter');
  });
});
