// A toy protocol used to exercise the session (frame = 7E <cmd> <len> <payload> <sum8>), its
// driver and a simulated device. Shared by core.test.js and session.test.js; not a test file.
import { FrameAssembler, FrameChannel, concat, sum8, u16le } from '@ubms/transport';
import { BaseDriver, buildSchema, field } from '../src/index.js';

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const toyFrame = (cmd, payload = []) => {
  const head = concat([0x7e, cmd, payload.length], payload);
  return concat(head, [sum8(head)]);
};

export function toyAssembler({ onFrame, onDiscard }) {
  return new FrameAssembler({
    sync: [[0x7e]],
    length: (b) => (b.length < 3 ? 0 : b[2] + 4),
    validate: (f) => sum8(f, 0, f.length - 1) === f.at(-1),
    onFrame,
    onDiscard,
  });
}

export class ToyDriver extends BaseDriver {
  constructor(def, ctx) {
    super(def, ctx);
    this.channel = new FrameChannel(ctx.link, { createAssembler: toyAssembler, describe: (f) => ({ name: `toy ${f[1]}` }) }).start();
  }
  get capabilities() {
    return { settings: true, writeSettings: true, streaming: false, pollIntervalMs: 50, minPollIntervalMs: 20 };
  }
  async probe({ timeout } = {}) {
    try {
      const f = await this.channel.request(toyFrame(0x01), { match: (fr) => fr[1] === 0x81, timeout: timeout ?? 300 });
      return { variant: `v${f[3]}` };
    } catch {
      return null;
    }
  }
  async poll() {
    const f = await this.channel.requestUnqueued(toyFrame(0x02), { match: (fr) => fr[1] === 0x82, timeout: 300 });
    this.publish({ voltage: u16le(f, 3) / 100, current: 1, cells: [3.3, 3.31] });
  }
  getSettingsSchema() {
    return buildSchema([field('cell.ovp', { min: 3, max: 4 }), field('cell.ovpr', { min: 3, max: 4 })]);
  }
  async readSettings() {
    const f = await this.channel.requestUnqueued(toyFrame(0x03), { match: (fr) => fr[1] === 0x83, timeout: 300 });
    return { 'cell.ovp': u16le(f, 3) / 1000, 'cell.ovpr': u16le(f, 5) / 1000 };
  }
  async writeSetting(id, value) {
    const raw = Math.round(value * 1000);
    const reg = id === 'cell.ovp' ? 1 : 2;
    await this.channel.requestUnqueued(toyFrame(0x04, [reg, raw & 0xff, raw >> 8]), { match: (fr) => fr[1] === 0x84, timeout: 300 });
  }
  dispose() {
    this.channel.stop();
    super.dispose();
  }
}

/** @param {Record<string, any>} over */
export function toyDefinition(over) {
  const def = { family: 'toy', vendor: 'Toy', protocol: 'Toy protocol', deviceType: 'bms', links: {}, ...over };
  def.create = (ctx) => new ToyDriver(def, ctx);
  return def;
}

export const serialProfiles = { serial: { profiles: [{ id: 'toy-9600', baudRate: 9600 }] } };
export const bleProfiles = { ble: { namePrefixes: ['TOY'], profiles: [{ id: 'p', service: 0xffe0, notify: 0xffe1, write: 0xffe1 }] } };

/**
 * Simulated toy device on the device side of a memory link: probe answer variant 7, pack voltage
 * 52.34 V, settings cell.ovp 3.65 V and cell.ovpr 3.4 V.
 * @param {any} device
 * @param {{ isSilent?: () => boolean, onWrite?: (n: number) => boolean | void }} [opts] onWrite
 *   returning false leaves the write unanswered
 */
export function toyDevice(device, { isSilent, onWrite } = {}) {
  const st = { ovp: 3650, ovpr: 3400, writes: 0, silent: false, answerReads: true };
  const silent = isSilent ?? (() => st.silent);
  device.on('data', (bytes) => {
    if (silent()) return;
    const cmd = bytes[1];
    if (cmd === 0x01) device.write(toyFrame(0x81, [7]));
    if (cmd === 0x02) device.write(toyFrame(0x82, [0x72, 0x14]));
    if (cmd === 0x03 && st.answerReads) device.write(toyFrame(0x83, [st.ovp & 0xff, st.ovp >> 8, st.ovpr & 0xff, st.ovpr >> 8]));
    if (cmd === 0x04) {
      st.writes++;
      if (onWrite?.(st.writes) === false) return;
      const raw = bytes[4] | (bytes[5] << 8);
      if (bytes[3] === 1) st.ovp = raw;
      else st.ovpr = raw;
      device.write(toyFrame(0x84));
    }
  });
  return st;
}
