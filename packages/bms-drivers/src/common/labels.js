import { msg } from '@ubms/bms-core';

/**
 * Labels of numbered temperature probes, `TEMP_LABELS[i]` for probe i + 1 (literals for the
 * translation checker). `msg()` returns its argument, so `TEMP_LABELS[i]` is the same text as
 * `Temperature ${i + 1}`. A family whose fallback text differs (for example a plain
 * "Temperature") takes `TEMP_LABELS.slice(0, n)` with its own probe count n.
 */
export const TEMP_LABELS = Object.freeze([
  msg('Temperature 1'),
  msg('Temperature 2'),
  msg('Temperature 3'),
  msg('Temperature 4'),
  msg('Temperature 5'),
  msg('Temperature 6'),
  msg('Temperature 7'),
  msg('Temperature 8'),
  msg('Temperature 9'),
  msg('Temperature 10'),
  msg('Temperature 11'),
  msg('Temperature 12'),
  msg('Temperature 13'),
  msg('Temperature 14'),
  msg('Temperature 15'),
  msg('Temperature 16'),
]);
