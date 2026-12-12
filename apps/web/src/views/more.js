import { html, css, nothing } from 'lit';
import { define, sharedStyles, icon, t } from '@ubms/ui';
import { releaseFileUrl, releaseGroups, releasePageUrl } from '../release.js';
import { AppView } from './view.js';

export class ViewMore extends AppView {
  static styles = [
    sharedStyles,
    css`
      :host {
        display: block;
        max-width: 760px;
      }
      .card {
        padding: 6px;
        margin-bottom: 12px;
      }
      .about {
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .about p {
        margin: 0;
        color: var(--ui-text-muted);
        font-size: 0.9rem;
      }
      .ver {
        font-family: var(--ui-mono);
        font-size: 0.82rem;
        color: var(--ui-text-faint);
      }
      .build {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 10px;
        font-size: 0.82rem;
        color: var(--ui-text-faint);
      }
      .build code {
        font-family: var(--ui-mono);
        user-select: all;
      }
      .build a {
        color: var(--ui-primary);
      }
      .downloads .group {
        white-space: nowrap;
      }
      .danger-row {
        padding: 10px;
      }
      .danger-row .btn {
        width: 100%;
      }
    `,
  ];

  /** @param {import('../controller.js').AppState} s */
  slice(s) {
    return { state: s.state, device: s.device };
  }

  render() {
    const { state, device } = this.sc.value;
    const connected = state === 'connected' || state === 'reconnecting';
    const env = this.ctrl.state.env;
    return html`
      <div class="card">
        ${connected
          ? html`<ui-list-row href="#/info" icon="info" heading=${t('Device information')} text=${device ? `${device.vendor}, ${t(device.protocol)}` : ''}></ui-list-row>`
          : nothing}
        <ui-list-row href="#/prefs" icon="cog" heading=${t('Preferences')} text=${t('Language, theme, text size, refresh interval')}></ui-list-row>
        <ui-list-row href="#/log" icon="terminal" heading=${t('Protocol log')} text=${t('Raw and decoded traffic, export for bug reports')}></ui-list-row>
        ${env.tauri ? html`<ui-list-row href="#/plugins" icon="plug" heading=${t('Plugins')} text=${t('Drivers for more devices from the plugins folder')}></ui-list-row>` : nothing}
      </div>
      ${connected
        ? html`<div class="card danger-row">
            <button class="btn danger" @click=${() => this.ctrl.disconnect()}>${icon('unlink', { size: 18 })}${t('Disconnect')}</button>
          </div>`
        : nothing}
      <div class="section-title">${t('About')}</div>
      <div class="card about">
        <div class="row"><b>ubms</b><span class="ver">${t('Version {version}', { version: __APP_VERSION__ })}</span></div>
        <div class="build">
          <span
            >${t('Build')}:
            ${__APP_COMMIT__ && __APP_REPOSITORY__
              ? html`<a href=${`${__APP_REPOSITORY__}/commit/${__APP_COMMIT__}`} target="_blank" rel="noopener" title=${__APP_COMMIT__}><code>${__APP_REVISION__}</code></a>`
              : html`<code title=${__APP_COMMIT__ || __APP_REVISION__}>${__APP_REVISION__}</code>`}</span
          >
          <span>${__BUILD_DATE__}</span>
        </div>
        ${__APP_REPOSITORY__
          ? html`<div class="build">
                <span>${t('Source code and releases')}: <a href=${__APP_REPOSITORY__} target="_blank" rel="noopener">${__APP_REPOSITORY__.replace(/^https?:\/\//, '')}</a></span>
                <span><a href=${releasePageUrl(__APP_REPOSITORY__, __APP_VERSION__)} target="_blank" rel="noopener">${t('Release notes {version}', { version: __APP_VERSION__ })}</a></span>
              </div>
              ${this.renderDownloads(__APP_REPOSITORY__, __APP_VERSION__)}`
          : nothing}
        <p>${t('Open source viewer and configurator for battery management systems. Works offline: the whole app is a single HTML file and talks to the device directly from the browser.')}</p>
        ${this.renderDevices()}
        <p>${t('Changing BMS settings is at your own risk. Wrong values can damage cells, the BMS or connected equipment.')}</p>
        <p class="faint" style="font-size:.8rem">MIT License · © 2026 ubms contributors</p>
        <p class="faint" style="font-size:.8rem">
          ${t('Browser support: {details}', {
            details: `Bluetooth ${env.webBluetooth ? '✓' : '✗'} · ${t('Serial')} ${env.webSerial ? '✓' : '✗'} · ${env.tauri ? 'Tauri' : env.platform}`,
          })}
        </p>
      </div>
    `;
  }

  /**
   * Supported device families: those with a driver that has worked with real devices, then the
   * others (packages/bms-core/src/driver.js `verified`).
   */
  renderDevices() {
    const families = this.ctrl.registry.families();
    const verified = families.filter((f) => f.drivers.some((d) => d.verified)).map((f) => f.vendor);
    const others = families.filter((f) => !f.drivers.some((d) => d.verified)).map((f) => f.vendor);
    return html`<p>${t('Supported devices: {list}.', { list: verified.join(', ') })}</p>
      ${others.length ? html`<p>${t('Also supported, not verified with real devices yet: {list}.', { list: others.join(', ') })}</p>` : nothing}`;
  }

  /**
   * Direct links to the files of the running version's GitHub release, grouped by platform. The
   * desktop app opens them in the default browser (../links.js), which downloads the file.
   * @param {string} repository
   * @param {string} version
   */
  renderDownloads(repository, version) {
    return html`<div class="build downloads">
      <span>${t('Download {version}', { version })}:</span>
      ${releaseGroups(version).map(
        (g) => html`<span class="group"
          >${g.platform}
          ${g.files.map(
            (f, i) => html`${i ? ', ' : ''}<a href=${releaseFileUrl(repository, version, f.file)} title=${f.file} rel="noopener">${t(f.label)}</a>`,
          )}</span
        >`,
      )}
    </div>`;
  }
}
define('view-more', ViewMore);
