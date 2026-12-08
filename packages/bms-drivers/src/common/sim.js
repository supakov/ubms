import { every } from './util.js';

/**
 * Plumbing shared by the device simulators (demo mode and tests).
 * @typedef {import('@ubms/transport').Link} Link
 */

/**
 * Write on the device side at once; write errors (a closed link) are ignored.
 * @param {Link} device
 * @param {Uint8Array} bytes
 */
export function send(device, bytes) {
  device.write(bytes).catch(() => {});
}

/**
 * Answer function of a simulator: writes `bytes` to the device side of the link after `delayMs`
 * (0: at once) unless the link is closed by then. With `chunk` the answer goes out in writes of
 * that many bytes (one notification each, as from a Bluetooth module), checked before each.
 * Write errors are ignored.
 * @param {Link} link device side
 * @param {number} delayMs
 * @param {{ chunk?: number }} [opts]
 * @returns {(bytes: Uint8Array, delay?: number) => void} `delay` overrides delayMs for one answer
 */
export function replier(link, delayMs, { chunk = 0 } = {}) {
  /** @param {Uint8Array} bytes */
  const send = async (bytes) => {
    if (!chunk) {
      if (link.isOpen) link.write(bytes).catch(() => {});
      return;
    }
    for (let i = 0; i < bytes.length && link.isOpen; i += chunk) await link.write(bytes.subarray(i, i + chunk)).catch(() => {});
  };
  return (bytes, delay = delayMs) => {
    if (delay > 0) {
      const t = setTimeout(() => void send(bytes), delay);
      /** @type {any} */ (t).unref?.();
    } else void send(bytes);
  };
}

/**
 * Feed the bytes arriving on the device side into `assembler` and advance the model by
 * `step(seconds)` every `stepMs` (0: no timer, the tests call `step` themselves).
 * @param {Link} link device side
 * @param {{ push: (chunk: Uint8Array) => void }} assembler
 * @param {(dt: number) => void} step
 * @param {number} stepMs
 * @returns {() => void} stop: ends the timer and the subscription
 */
export function serve(link, assembler, step, stepMs) {
  const off = link.on('data', (/** @type {Uint8Array} */ chunk) => assembler.push(chunk));
  const stopTimer = stepMs > 0 ? every(() => step(stepMs / 1000), stepMs) : () => {};
  return () => {
    stopTimer();
    off();
  };
}

/**
 * Indexes of the lowest and the highest value (the first one on a tie) and the values.
 * @param {number[]} values
 * @returns {{ min: number, max: number, minIndex: number, maxIndex: number }} min and max are
 *   undefined for no values
 */
export function extremes(values) {
  let minIndex = 0;
  let maxIndex = 0;
  values.forEach((v, i) => {
    if (v < values[minIndex]) minIndex = i;
    if (v > values[maxIndex]) maxIndex = i;
  });
  return { min: values[minIndex], max: values[maxIndex], minIndex, maxIndex };
}
