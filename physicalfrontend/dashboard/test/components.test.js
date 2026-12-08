// Redesign UI-3: the shared pieces (components.js) on the fake DOM. Ids: a long id is shortened, its full form in the tooltip and
// the accessible name, and a copy button hands the full id over; the id is text, never a link. Status badges: the words, an icon
// of the tone (none for muted) and data-state for the colour. Empty states and a section's failed load with Retry, one form each.
// The clipboard is written only on a click; a browser without it, or one that refuses, says false.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHORT_ID_MAX, badgeCell, cellText, copyToClipboard, emptyState, idChip, idRef, renderCell, sectionError, setEmptyText, setStatusLine, shortId, statusBadge,
} from '../components.js';
import { all, byRole, fakeDocument } from './fakeDom.js';

const LONG = 'pay_3f2a91c0e7d84b5c9c2d';

describe('ids', () => {
  test('shortId: whole up to 12 characters; else the first six, an ellipsis and the last four', () => {
    assert.equal(SHORT_ID_MAX, 12);
    assert.equal(shortId('u1'), 'u1');
    assert.equal(shortId('abcdefghijkl'), 'abcdefghijkl');
    assert.equal(shortId('abcdefghijklm'), 'abcdef…jklm');
    assert.equal(shortId(LONG), 'pay_3f…9c2d');
    assert.equal(shortId(42), '42');
  });

  test('idChip: the short text, the full id as tooltip and accessible name; a copy button named with the full id', () => {
    const { doc } = fakeDocument();
    const copied = [];
    const chip = idChip(doc, LONG, (id) => copied.push(id), 'payment-id');
    const code = byRole(chip, 'payment-id');
    assert.equal(chip.getAttribute('class'), 'id-chip');
    assert.equal(code.tagName, 'CODE');
    assert.equal(code.textContent, 'pay_3f…9c2d');
    assert.equal(code.getAttribute('title'), LONG);
    assert.equal(code.getAttribute('aria-label'), LONG, 'a screen reader hears the whole id');
    const copy = byRole(chip, 'id-copy');
    assert.equal(copy.tagName, 'BUTTON');
    assert.equal(copy.getAttribute('type'), 'button');
    assert.equal(copy.getAttribute('aria-label'), `Copy ID ${LONG}`);
    assert.equal(copy.getAttribute('title'), 'Copy ID');
    assert.equal(copy.textContent, '', 'an icon only');
    assert.deepEqual(copied, [], 'nothing copied before a click');
    copy.dispatch('click');
    assert.deepEqual(copied, [LONG], 'the full id, never the short one');
    assert.equal(all(chip).some((e) => e.tagName === 'A' || e.getAttribute('href') !== null), false, 'never a link');
  });

  test('idChip: a short id has no aria-label of its own; without onCopy there is no copy button', () => {
    const { doc } = fakeDocument();
    const chip = idChip(doc, 'u1', undefined);
    const code = all(chip).find((e) => e.tagName === 'CODE');
    assert.equal(code.textContent, 'u1');
    assert.equal(code.getAttribute('title'), 'u1');
    assert.equal(code.getAttribute('aria-label'), null);
    assert.equal(byRole(chip, 'id-copy'), null);
  });

  test('an id with markup stays text', () => {
    const { doc } = fakeDocument();
    const chip = idChip(doc, '<img src=x onerror=alert(1)>', () => {});
    assert.equal(all(chip).some((e) => e.tagName === 'IMG'), false);
    assert.equal(all(chip).find((e) => e.tagName === 'CODE').getAttribute('title'), '<img src=x onerror=alert(1)>');
  });
});

describe('status badges', () => {
  test('the words, an icon of the tone and data-state; muted has no icon', () => {
    const { doc } = fakeDocument();
    for (const [tone, shape] of [['ok', true], ['warn', true], ['bad', true], ['info', true], ['muted', false]]) {
      const b = statusBadge(doc, tone, `State ${tone}`);
      assert.equal(b.getAttribute('class'), 'badge');
      assert.equal(b.getAttribute('data-state'), tone);
      assert.equal(b.getAttribute('data-role'), 'status-badge');
      assert.equal(b.textContent, `State ${tone}`, 'the words say the status');
      assert.equal(all(b).some((e) => e.tagName === 'SVG'), shape, tone);
    }
  });
});

describe('cells', () => {
  test('cellText: plain text with the full ids and the badge words', () => {
    assert.equal(cellText('plain'), 'plain');
    assert.equal(cellText(idRef(LONG)), LONG);
    assert.equal(cellText(badgeCell('ok', 'Active')), 'Active');
    assert.equal(cellText(['Payment ', idRef('p1'), ' is ', badgeCell('warn', 'Pending'), ['; by ', idRef('a')]]), 'Payment p1 is Pending; by a');
    assert.equal(Object.isFrozen(idRef('x')) && Object.isFrozen(badgeCell('ok', 'x')), true);
  });

  test('renderCell: text as text, an id as a chip (copy when given), a status as a badge', () => {
    const { doc } = fakeDocument();
    const copied = [];
    const holder = doc.createElement('p');
    for (const n of renderCell(doc, ['Operator ', idRef(LONG), ' ', badgeCell('bad', 'Rejected')], (id) => copied.push(id))) {
      holder.appendChild(typeof n === 'string' ? doc.createTextNode(n) : n);
    }
    assert.equal(holder.textContent, 'Operator pay_3f…9c2d Rejected');
    assert.equal(byRole(holder, 'status-badge').getAttribute('data-state'), 'bad');
    byRole(holder, 'id-copy').dispatch('click');
    assert.deepEqual(copied, [LONG]);
    assert.deepEqual(renderCell(doc, 'x'), ['x']);
  });
});

describe('empty states and section errors', () => {
  test('emptyState: one form, its role and words; setEmptyText changes the words only', () => {
    const { doc } = fakeDocument();
    const e = emptyState(doc, 'payments-empty', 'No payments.');
    assert.equal(e.getAttribute('class'), 'empty-state');
    assert.equal(e.getAttribute('data-role'), 'payments-empty');
    assert.equal(e.textContent, 'No payments.');
    assert.equal(all(e).some((x) => x.tagName === 'SVG'), true);
    setEmptyText(e, 'No pending payments.');
    assert.equal(e.textContent, 'No pending payments.');
    assert.equal(all(e).some((x) => x.tagName === 'SVG'), true, 'the icon stays');
  });

  test('sectionError: hidden until shown; names the section, says the error, Retry calls the reload once per click; busy disables it', () => {
    const { doc } = fakeDocument();
    let retries = 0;
    const s = sectionError(doc, 'subscriptions-error', 'Subscriptions', () => { retries += 1; });
    assert.equal(s.element.hidden, true);
    assert.equal(s.element.getAttribute('role'), 'alert');
    s.show('The subscriptions could not be loaded: Server error.');
    assert.equal(s.element.hidden, false);
    assert.equal(byRole(s.element, 'subscriptions-error-text').textContent, 'The subscriptions could not be loaded: Server error.');
    assert.equal(s.element.textContent, 'SubscriptionsThe subscriptions could not be loaded: Server error.Retry');
    const retry = byRole(s.element, 'subscriptions-error-retry');
    retry.dispatch('click');
    assert.equal(retries, 1);
    s.show('Still failing.', true);
    assert.equal(retry.disabled, true);
    retry.dispatch('click');
    assert.equal(retries, 1, 'nothing while the section loads');
    s.show('');
    assert.equal(s.element.hidden, true);
  });
});

describe('setStatusLine', () => {
  test('the same words; the empty-state design (data-state empty, the empty icon) only when empty; its role is kept', () => {
    const { doc } = fakeDocument();
    const line = doc.createElement('p');
    line.setAttribute('data-role', 'sales-round');
    setStatusLine(doc, line, 'No live round: nothing is being sold.', true);
    assert.equal(line.textContent, 'No live round: nothing is being sold.');
    assert.equal(line.getAttribute('data-state'), 'empty');
    assert.equal(line.getAttribute('data-role'), 'sales-round');
    assert.deepEqual(line.childNodes.map((n) => n.tagName ?? '#text'), ['SVG', '#text']);
    setStatusLine(doc, line, 'Showing 2 of 2.', false);
    assert.equal(line.textContent, 'Showing 2 of 2.');
    assert.equal(line.getAttribute('data-state'), 'text');
    assert.equal(all(line).some((e) => e.tagName === 'SVG'), false);
  });

  test('unchanged words and state leave the line as it is (a polite live region is not announced again)', () => {
    const { doc } = fakeDocument();
    const line = doc.createElement('p');
    setStatusLine(doc, line, 'No live round.', true);
    const first = line.childNodes[1];
    setStatusLine(doc, line, 'No live round.', true);
    assert.equal(line.childNodes[1], first);
  });
});

describe('copyToClipboard', () => {
  test('writes the text only when called; true when the browser takes it', async () => {
    const written = [];
    const win = { navigator: { clipboard: { writeText: async (t) => { written.push(t); } } } };
    assert.equal(await copyToClipboard(win, LONG), true);
    assert.deepEqual(written, [LONG]);
  });

  test('false without a clipboard, or when the browser refuses; never throws', async () => {
    assert.equal(await copyToClipboard({}, 'x'), false);
    assert.equal(await copyToClipboard(null, 'x'), false);
    assert.equal(await copyToClipboard({ navigator: {} }, 'x'), false);
    assert.equal(await copyToClipboard({ navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } } }, 'x'), false);
  });
});
