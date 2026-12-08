/**
 * Link profiles of the driver definitions (`links.ble.profiles`, `links.serial.profiles`), built
 * with the key order and values the definitions have always had (frozen).
 */

/**
 * GATT profile: one service with a notify and a write characteristic.
 * @param {string} id
 * @param {string} label shown in the connect dialog, for example 'FF00 (FF01/FF02)'
 * @param {[number, number, number]} uuids service, notify and write characteristic (16 bit)
 * @param {'auto'|'without-response'|'prefer-without-response'|'with-response'} writeMode
 * @param {number} [chunkSize] largest GATT write in bytes
 */
export function gattProfile(id, label, [service, notify, write], writeMode, chunkSize = 20) {
  return Object.freeze({ id, label, service, notify, write, writeMode, chunkSize });
}

/**
 * Serial profile, 8 data bits, 1 stop bit, no parity.
 * @param {string} id
 * @param {string} label for example 'RS485 9600 8N1'
 * @param {number} baudRate
 */
export function serialProfile(id, label, baudRate) {
  return Object.freeze({ id, label, baudRate, dataBits: /** @type {const} */ (8), stopBits: /** @type {const} */ (1), parity: /** @type {const} */ ('none') });
}
