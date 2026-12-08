import { msg, relation } from '@ubms/bms-core';

/**
 * Cross-field checks of the settings schemas (`validate` and `warn` of a field).
 * @typedef {(values: Record<string, any>) => string | null} Check
 */

export const PROT_ABOVE_REC = msg('Protection must be above its recovery value');
export const REC_BELOW_PROT = msg('Recovery must be below protection');
export const PROT_BELOW_REC = msg('Protection must be below its recovery value');
export const REC_ABOVE_PROT = msg('Recovery must be above protection');

/**
 * One check out of several: the first failing check wins.
 * @param {...Check} checks
 * @returns {Check}
 */
export function allOf(...checks) {
  return (values) => {
    for (const c of checks) {
      const e = c(values);
      if (e) return e;
    }
    return null;
  };
}

/**
 * Checks of a protection limit and its recovery value: for a 'high' limit (overvoltage,
 * overtemperature) the limit must be above the recovery, for a 'low' limit below it.
 * @param {string} limit field id
 * @param {string} recovery field id
 * @param {'high'|'low'} kind
 * @returns {{ limit: Check, recovery: Check }}
 */
export const recoveryPair = (limit, recovery, kind) =>
  kind === 'high'
    ? { limit: relation(limit, '>', recovery, PROT_ABOVE_REC), recovery: relation(recovery, '<', limit, REC_BELOW_PROT) }
    : { limit: relation(limit, '<', recovery, PROT_BELOW_REC), recovery: relation(recovery, '>', limit, REC_ABOVE_PROT) };

/**
 * Pack limit against cell limit times cell count (`system.cell_count`): a non-blocking warning
 * when they differ by more than one cell step.
 * @param {string} packId
 * @param {string} cellId
 * @returns {Check}
 */
export function packWarning(packId, cellId) {
  return (values) => {
    const pack = values[packId];
    const cell = values[cellId];
    const n = values['system.cell_count'];
    if (![pack, cell, n].every(Number.isFinite) || n < 1) return null;
    return Math.abs(pack - cell * n) > cell ? msg('The pack limit does not match the cell limit times the cell count') : null;
  };
}
