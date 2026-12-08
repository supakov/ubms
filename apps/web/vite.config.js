import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sharedCatalogKeys } from './build/catalogs.js';
import { packSingleFile } from './build/pack.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/** @param {string} cmd */
function git(cmd) {
  try {
    return execSync(`git ${cmd}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return '';
  }
}

/**
 * Commit of the build: the full hash for links, the short one for display. A build from a working
 * tree with uncommitted changes to tracked files gets a "-dirty" suffix, so a build always tells
 * whether it matches a commit. The checked out commit comes first: GITHUB_SHA names the commit
 * that started the workflow, which is not the built one when a tag is rebuilt by hand.
 */
function buildCommit() {
  const full = git('rev-parse HEAD') || process.env.GITHUB_SHA || '';
  if (!full) return { full: '', short: 'dev' };
  const dirty = !process.env.GITHUB_SHA && git('status --porcelain --untracked-files=no') !== '';
  return { full, short: `${full.slice(0, 7)}${dirty ? '-dirty' : ''}` };
}

const repoUrl = String(pkg.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '');

/**
 * Next to dist/index.html (what static hosts such as Vercel and the desktop app serve) the build
 * writes the same file as dist/ubms.html, the name used for downloads and releases.
 */
const appFileCopy = {
  name: 'ubms-app-file-copy',
  apply: /** @type {'build'} */ ('build'),
  enforce: /** @type {'post'} */ ('post'),
  closeBundle() {
    const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
    if (existsSync(`${dist}index.html`)) copyFileSync(`${dist}index.html`, `${dist}ubms.html`);
  },
};

/** Folders of the translation catalogs: the app's and the UI kit's. */
const catalogDirs = [fileURLToPath(new URL('./src/locales/', import.meta.url)), fileURLToPath(new URL('../../packages/ui/locales/', import.meta.url))];

/**
 * The production build is ONE self-contained HTML file, dist/index.html, copied to
 * dist/ubms.html (scripts, styles, icons and translations inlined), that works offline from disk,
 * from any static host and inside the Tauri webview. The app script in it is packed: stored
 * gzip-compressed as text and unpacked by a small start script when the page opens
 * (docs/decisions/0012-packed-single-file.md). Set UBMS_UNPACKED=1 to keep the script readable,
 * or UBMS_MULTIFILE=1 to get a regular multi-file build (both useful for debugging bundle size).
 */
export default defineConfig(({ command }) => {
  const commit = command === 'build' ? buildCommit() : { full: '', short: 'dev' };
  const singleFile = process.env.UBMS_MULTIFILE ? [] : [viteSingleFile({ removeViteModuleLoader: true })];
  const pack = process.env.UBMS_MULTIFILE || process.env.UBMS_UNPACKED ? [] : [packSingleFile()];
  return {
    base: './',
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __APP_REVISION__: JSON.stringify(commit.short),
      __APP_COMMIT__: JSON.stringify(commit.full),
      __APP_REPOSITORY__: JSON.stringify(repoUrl),
      __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
    },
    // Order matters: the packer works on the HTML file that vite-plugin-singlefile writes.
    plugins: [sharedCatalogKeys({ dirs: catalogDirs }), ...singleFile, ...pack, appFileCopy],
    build: {
      target: 'es2022',
      outDir: '../../dist',
      emptyOutDir: true,
      assetsInlineLimit: 100_000_000,
      cssCodeSplit: false,
      // The single file has no module preload links, so the polyfill for them is dead code.
      modulePreload: { polyfill: false },
      reportCompressedSize: false,
    },
    server: {
      host: 'localhost',
      port: 5173,
    },
  };
});
