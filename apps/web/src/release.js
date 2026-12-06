/**
 * Files of a GitHub release of ubms, named as the release workflow publishes them: the web build
 * (ubms.html), the desktop installers (Tauri bundles collected by scripts/collect-desktop.mjs) and
 * the Android apk (.github/workflows/android.yml). The About block links to them for the running
 * version, and the release workflow checks that every one of them was built before it publishes.
 *
 * The module imports nothing, so the release workflow can load it with plain Node before
 * `npm ci`. That is why it has its own copy of the msg() marker of @ubms/bms-core.
 *
 * @typedef {Object} ReleaseFile
 * @property {string} platform shown before the group of links; not translated
 * @property {string} label link text: a file type, or a msg() literal that the UI translates
 * @property {string} file asset name in the release
 */

/** Marks a string for translation extraction (scripts/i18n-check.mjs); the UI translates it. */
const msg = (/** @type {string} */ s) => s;

/**
 * @param {string} version for example "0.1.4"
 * @returns {ReleaseFile[]}
 */
export function releaseFiles(version) {
  return [
    { platform: 'Windows', label: 'exe', file: `ubms_${version}_x64-setup.exe` },
    { platform: 'Windows', label: 'msi', file: `ubms_${version}_x64_en-US.msi` },
    { platform: 'Windows', label: msg('portable exe'), file: `ubms_${version}_x64_portable.exe` },
    { platform: 'macOS', label: 'dmg', file: `ubms_${version}_universal.dmg` },
    { platform: 'Linux', label: 'deb', file: `ubms_${version}_amd64.deb` },
    { platform: 'Linux', label: 'rpm', file: `ubms-${version}-1.x86_64.rpm` },
    { platform: 'Linux', label: 'AppImage', file: `ubms_${version}_amd64.AppImage` },
    { platform: 'Android', label: 'apk', file: `ubms_${version}_android.apk` },
    { platform: 'HTML', label: 'ubms.html', file: 'ubms.html' },
  ];
}

/** @param {string} version */
export const releaseTag = (version) => `v${version}`;

/**
 * The GitHub release page of a version: its notes (docs/releases/<version>.md) and its files.
 * @param {string} repository for example "https://github.com/supakov/ubms"
 * @param {string} version
 */
export const releasePageUrl = (repository, version) => `${repository}/releases/tag/${releaseTag(version)}`;

/**
 * Direct download link of one release file.
 * @param {string} repository
 * @param {string} version
 * @param {string} file
 */
export const releaseFileUrl = (repository, version, file) =>
  `${repository}/releases/download/${releaseTag(version)}/${encodeURIComponent(file)}`;

/**
 * Release files grouped by platform, in the order of releaseFiles().
 * @param {string} version
 * @returns {{ platform: string, files: ReleaseFile[] }[]}
 */
export function releaseGroups(version) {
  /** @type {{ platform: string, files: ReleaseFile[] }[]} */
  const groups = [];
  for (const f of releaseFiles(version)) {
    const last = groups.at(-1);
    if (last?.platform === f.platform) last.files.push(f);
    else groups.push({ platform: f.platform, files: [f] });
  }
  return groups;
}
