/**
 * The key table of the EcoFlow Bluetooth session (docs/protocols/ecoflow.md, spec 3.3): 65,280
 * bytes that the session key derivation indexes with a seed from the device.
 *
 * The table comes from the EcoFlow app; open source projects publish copies (ha-ef-ble and
 * ef-ble-reverse under Apache-2.0). This build does not include it, so the driver recognises
 * EcoFlow stations but cannot open their session, and says so. The demo mode and the tests use
 * a synthetic table on both sides of the link.
 * @type {Uint8Array | null}
 */
export const KEY_TABLE = null;
