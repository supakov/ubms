import { BaseDriver, msg } from '@ubms/bms-core';

/**
 * Base class of the built in drivers. They keep their FrameChannel in `this.channel` (the
 * unsubscribe function of a frame listener, if any, in `this.offFrame`), and a driver with a
 * fixed settings schema keeps it in `this.schema` (its fields in `this.fields`).
 * Internal to bms-drivers: plugins extend BaseDriver (docs/plugins.md), whose defaults do not
 * change.
 */
export class ChannelDriver extends BaseDriver {
  /** @returns {import('@ubms/bms-core/settings').SettingsSchema | null} */
  getSettingsSchema() {
    return this.schema ?? null;
  }

  /**
   * Field of a settings write: an unknown id throws "Unknown setting", a read only field (or one
   * for which `refuse(f)` is true) throws "This value is read only".
   * @param {string} id
   * @param {(f: import('@ubms/bms-core/settings').SettingField) => boolean} [refuse]
   * @param {Map<string, import('@ubms/bms-core/settings').SettingField>} [fields] default this.fields
   */
  writableField(id, refuse, fields = this.fields) {
    const f = fields.get(id);
    if (!f) throw new Error(msg('Unknown setting'));
    if (f.readOnly || refuse?.(f)) throw new Error(msg('This value is read only'));
    return f;
  }

  /** Warning in the protocol log, attributed to this driver. @param {string} text */
  logWarn(text) {
    this.log?.warn(text, { source: this.definition.id });
  }

  /** Event in the protocol log, attributed to this driver. @param {string} text */
  logEvent(text) {
    this.log?.event(text, { source: this.definition.id });
  }

  dispose() {
    this.offFrame?.();
    this.channel?.stop();
    super.dispose();
  }
}
