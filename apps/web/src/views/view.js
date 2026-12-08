import { UiElement, StoreController } from '@ubms/ui';

/**
 * Base class of the app's screens. `ctrl` is the AppController; `sc.value` holds the part of the
 * app state that `slice()` picks, and the view renders again when that part changes (shallow
 * comparison).
 */
export class AppView extends UiElement {
  static properties = { ctrl: { attribute: false } };

  constructor() {
    super();
    /** @type {import('../controller.js').AppController} */
    this.ctrl = /** @type {any} */ (null);
  }

  connectedCallback() {
    super.connectedCallback();
    this.sc = new StoreController(this, this.ctrl.store, (s) => this.slice(s));
  }

  /**
   * The part of the app state this view shows.
   * @param {import('../controller.js').AppState} s
   * @returns {any}
   */
  slice(s) {
    return s;
  }
}

/**
 * Enter and Space activate an element with role="button" (a list row, a log entry head) like a
 * real button.
 * @param {KeyboardEvent} e
 */
export function activateOnKey(e) {
  if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat) return;
  e.preventDefault();
  /** @type {HTMLElement} */ (e.currentTarget).click();
}
