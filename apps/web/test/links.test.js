import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLinksOutside, outsideLink } from '../src/links.js';

const ORIGIN = 'http://tauri.localhost';
/** A link as the event path holds it: `href` is the resolved address. */
const link = (/** @type {string} */ href) => ({ tagName: 'A', href });
const span = { tagName: 'SPAN' };
const host = { tagName: 'VIEW-MORE' };

test('outsideLink: the nearest link on the path decides, links of the app stay inside', () => {
  const release = 'https://github.com/supakov/ubms/releases/tag/v0.1.9';
  assert.equal(outsideLink([span, link(release), host], ORIGIN), release);
  assert.equal(outsideLink([link(`${ORIGIN}/#/prefs`), link(release)], ORIGIN), null);
  assert.equal(outsideLink([link('mailto:someone@example.com')], ORIGIN), 'mailto:someone@example.com');
  assert.equal(outsideLink([link('javascript:void 0')], ORIGIN), null);
  assert.equal(outsideLink([link('')], ORIGIN), null);
  // SVG links carry an object in href; lower case tag names (XHTML, SVG) count as links too.
  assert.equal(outsideLink([{ tagName: 'a', href: { baseVal: release } }, link(release)], ORIGIN), null);
  assert.equal(outsideLink([{ tagName: 'a', href: release }], ORIGIN), release);
  assert.equal(outsideLink([span, host, {}], ORIGIN), null);
  // The same address on another origin, as in a dev server.
  assert.equal(outsideLink([link('http://localhost:5173/#/more')], ORIGIN), 'http://localhost:5173/#/more');
});

/** A document stand-in that keeps its listeners. */
function fakeTarget() {
  /** @type {Map<string, (e: any) => void>} */
  const listeners = new Map();
  return {
    listeners,
    addEventListener: (/** @type {string} */ type, /** @type {any} */ fn) => listeners.set(type, fn),
    removeEventListener: (/** @type {string} */ type) => listeners.delete(type),
  };
}

/** @param {string} type @param {number} button @param {any[]} path */
function fakeEvent(type, button, path, defaultPrevented = false) {
  return {
    type,
    button,
    defaultPrevented,
    prevented: false,
    composedPath: () => path,
    preventDefault() {
      this.prevented = true;
    },
  };
}

test('openLinksOutside: primary and middle clicks on outside links go to open(), others stay', async () => {
  const target = fakeTarget();
  /** @type {string[]} */
  const opened = [];
  /** @type {string[]} */
  const failures = [];
  const remove = openLinksOutside(
    async (url) => {
      opened.push(url);
      if (url.endsWith('fail')) throw new Error('refused');
    },
    { target: /** @type {any} */ (target), origin: ORIGIN, onError: (err, url) => failures.push(`${url}: ${/** @type {Error} */ (err).message}`) },
  );
  const click = /** @type {(e: any) => void} */ (target.listeners.get('click'));
  const aux = /** @type {(e: any) => void} */ (target.listeners.get('auxclick'));

  const outside = fakeEvent('click', 0, [span, link('https://github.com/supakov/ubms'), host]);
  click(outside);
  assert.equal(outside.prevented, true);
  const middle = fakeEvent('auxclick', 1, [link('https://github.com/supakov/ubms/releases')]);
  aux(middle);
  assert.equal(middle.prevented, true);

  // Not handled: links of the app, the secondary button, a middle button "click", a click that a
  // component already handled.
  for (const e of [
    fakeEvent('click', 0, [link(`${ORIGIN}/#/log`)]),
    fakeEvent('auxclick', 2, [link('https://example.com/')]),
    fakeEvent('click', 1, [link('https://example.com/')]),
    fakeEvent('click', 0, [link('https://example.com/')], true),
  ]) {
    (e.type === 'click' ? click : aux)(e);
    assert.equal(e.prevented, false, `${e.type} ${e.button}`);
  }
  assert.deepEqual(opened, ['https://github.com/supakov/ubms', 'https://github.com/supakov/ubms/releases']);

  // A refused URL is reported, the navigation stays cancelled.
  const refused = fakeEvent('click', 0, [link('https://example.com/fail')]);
  click(refused);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(refused.prevented, true);
  assert.deepEqual(failures, ['https://example.com/fail: refused']);

  remove();
  assert.equal(target.listeners.size, 0);
});
