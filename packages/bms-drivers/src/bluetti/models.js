/**
 * BLUETTI models, their register layout (V1 or V2, spec 3) and the per-model exceptions of the
 * output switches (docs/protocols/bluetti.md, "spec" below).
 */

/** Models with the V1 layout: device type at register 10, SOC at 43, settings at 3000.. (spec 3.1). */
export const V1_MODELS = Object.freeze(['AC200PL', 'AC200L', 'AC200M', 'AC300', 'AC500', 'EB3A', 'EP500', 'EP500P']);

/** Models with the V2 layout: device type at 110 (byte swapped), SOC at 102, switches 2011/2012 (spec 3.2). */
export const V2_MODELS = Object.freeze([
  'AC2A',
  'AC2P',
  'AC50B',
  'AC60',
  'AC60P',
  'AC70',
  'AC70P',
  'AC180',
  'AC180P',
  'AC180T',
  'AP300',
  'EL10',
  'EL30V2',
  'EL100V2',
  'EP600',
  'EP760',
  'EP800',
  'EP2000',
  'Handsfree 1',
  'Handsfree 2',
  'PR30V2',
  'PR100V2',
]);

/**
 * Advertised name: the model followed by the serial digits, for example `AC200PL2425000061395`
 * (spec 1.4, regex of bluetti-bt-lib). The digits are required, so `AC200PL` alone is no match and
 * `AC200PL2425...` never matches `AC200L`.
 */
export const NAME_PATTERN =
  /^(AC2A|AC2P|AC50B|AC60|AC60P|AC70|AC70P|AC180|AC180T|AC180P|AC200L|AC200M|AC200PL|AC300|AC500|AP300|EB3A|EL10|EL100V2|EL30V2|EP500|EP500P|EP600|EP760|EP800|EP2000|Handsfree\s[12]|PR30V2|PR100V2)(\d+)$/;

/**
 * Name prefixes for the Bluetooth chooser (spec 1.4, the list of the Home Assistant integration,
 * without the EBOX and PBOX accessories).
 */
export const NAME_PREFIXES = Object.freeze(['AC1', 'AC2', 'AC3', 'AC5', 'AC6', 'AC7', 'AC8', 'AP3', 'EB3A', 'EL1', 'EL2', 'EL3', 'EP2', 'EP5', 'EP6', 'EP7', 'EP8', 'Handsfree', 'PR1', 'PR3']);

/**
 * Model of an advertised name, or null.
 * @param {string | undefined} name
 */
export function modelFromName(name) {
  const m = NAME_PATTERN.exec(name ?? '');
  return m ? m[1].replace(/\s+/, ' ') : null;
}

/**
 * Layout of a known model (V1 or V2), or null.
 * @param {string | null | undefined} model
 * @returns {1 | 2 | null}
 */
export function layoutOf(model) {
  if (!model) return null;
  if (V1_MODELS.includes(model)) return 1;
  if (V2_MODELS.includes(model)) return 2;
  return null;
}

/**
 * Battery capacity in Wh from the vendor's specification sheets, used only to estimate the time
 * to empty or full. Models with expansion batteries only (AC300, AC500, EP600) are left out.
 * @type {Readonly<Record<string, number>>}
 */
export const CAPACITY_WH = Object.freeze({
  AC200PL: 2304,
  AC200L: 2048,
  AC200M: 2048,
  EB3A: 268,
  EP500: 5100,
  EP500P: 5100,
  AC2A: 204.8,
  AC70: 768,
  AC180: 1152,
  AC180P: 1440,
});

/**
 * Output switches of a model: register of the set point, whether it can be written, and how a
 * value reads as "on" (spec 5.5, 5.8, 5.9).
 * @typedef {{ register: number, writable: boolean, isOn?: (raw: number) => boolean | undefined }} SwitchRegister
 * @typedef {{ ac?: SwitchRegister, dc?: SwitchRegister }} SwitchMap
 */

/** A strict boolean register: 1 on, 0 off, anything else unknown (spec 2.3, 6.5). @param {number} raw */
export const boolRegister = (raw) => (raw === 1 ? true : raw === 0 ? false : undefined);

/**
 * @param {string | null} model
 * @param {1 | 2} layout
 * @returns {SwitchMap}
 */
export function switchesOf(model, layout) {
  if (layout === 1) {
    // 3007 AC, 3008 DC (12 V and USB together): read on a real AC200PL, writes checked on an
    // AC200L (3007) and with the AC200PL frame of bluetti-mac (3008), spec 5.5.
    return { ac: { register: 3007, writable: true }, dc: { register: 3008, writable: true } };
  }
  switch (model) {
    case 'AC2A':
      // AC state is reported at 1509, not 2011 (spec 5.9); not written until confirmed.
      return { ac: { register: 1509, writable: false }, dc: { register: 2012, writable: true } };
    case 'AC2P':
      // 2011 reads 1 for on and 3 for off (spec 5.9); the value to write is unknown.
      return { ac: { register: 2011, writable: false, isOn: (raw) => raw === 1 }, dc: { register: 2012, writable: true } };
    case 'EP760':
      // AC switch at 2208 (spec 5.9); not written until confirmed.
      return { ac: { register: 2208, writable: false }, dc: { register: 2012, writable: true } };
    default:
      return { ac: { register: 2011, writable: true }, dc: { register: 2012, writable: true } };
  }
}
