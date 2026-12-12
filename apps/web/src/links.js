/**
 * Links to other sites in the desktop app. A Tauri window ignores `target="_blank"` and would load
 * any other link in place of the app, so the desktop app hands such links to the default browser
 * through the opener plugin (apps/desktop/src-tauri/src/lib.rs, docs/tauri.md). Browsers open the
 * links themselves; there the handler is not installed.
 */

/** Schemes that the default application opens (the plugin's default scope also allows tel:). */
const OUTSIDE = /^(https?|mailto):/i;

/**
 * The URL that a click should open outside the app: the nearest link on the event path whose
 * address leaves the app's origin. Links inside the app (`#/prefs`) and anything that is not a
 * link give null.
 * @param {EventTarget[]} path `event.composedPath()`, so links inside shadow roots count
 * @param {string} origin `location.origin` of the app
 * @returns {string | null}
 */
export function outsideLink(path, origin) {
  for (const node of path) {
    const el = /** @type {any} */ (node);
    if (typeof el?.tagName !== 'string' || el.tagName.toUpperCase() !== 'A') continue;
    // SVG links carry an object in `href`; the nearest link decides either way.
    const href = typeof el.href === 'string' ? el.href : '';
    if (!OUTSIDE.test(href)) return null;
    try {
      return new URL(href).origin === origin ? null : href;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Send clicks on links to other sites to `open` instead of the window: the primary button
 * (`click`) and the middle button (`auxclick`, which would ask for a new window).
 * @param {(url: string) => Promise<unknown>} open
 * @param {{ target?: EventTarget, origin?: string, onError?: (err: unknown, url: string) => void }} [opts]
 * @returns {() => void} removes the handler
 */
export function openLinksOutside(open, { target = document, origin = location.origin, onError = () => {} } = {}) {
  /** @param {Event} e */
  const handler = (e) => {
    const button = /** @type {MouseEvent} */ (e).button;
    if (e.defaultPrevented || button !== (e.type === 'auxclick' ? 1 : 0)) return;
    const url = outsideLink(e.composedPath(), origin);
    if (!url) return;
    e.preventDefault();
    open(url).catch((err) => onError(err, url));
  };
  target.addEventListener('click', handler);
  target.addEventListener('auxclick', handler);
  return () => {
    target.removeEventListener('click', handler);
    target.removeEventListener('auxclick', handler);
  };
}

/**
 * Open a URL in the default application of the system through the opener plugin of the desktop
 * app (command `open_url`, allowed for http, https, mailto and tel by the capability file).
 * @param {string} url
 */
export function tauriOpenUrl(url) {
  return /** @type {any} */ (window).__TAURI__.core.invoke('plugin:opener|open_url', { url });
}
