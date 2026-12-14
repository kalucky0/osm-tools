import { watch } from 'node:fs';
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pkg from '../package.json';

const ROOT = resolve(import.meta.dir, '..');
const DIST = join(ROOT, 'dist');
const isWatch = Bun.argv.includes('--watch');

async function copyIcons() {
  const iconsDir = join(ROOT, 'assets/icons');
  await mkdir(join(DIST, 'icons'), { recursive: true });
  for (const file of await readdir(iconsDir)) {
    if (file.endsWith('.png')) {
      await copyFile(join(iconsDir, file), join(DIST, 'icons', file));
    }
  }
}

async function writeManifest() {
  const manifest = await Bun.file(join(ROOT, 'manifest.json')).json();
  manifest.version = pkg.version;
  await Bun.write(join(DIST, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function buildBundles() {
  const result = await Bun.build({
    entrypoints: [
      join(ROOT, 'src/content/main.ts'),
      join(ROOT, 'src/background/main.ts'),
      join(ROOT, 'src/popup/popup.html'),
    ],
    root: join(ROOT, 'src'),
    outdir: DIST,
    naming: { chunk: '[dir]/[name]-[hash].[ext]', asset: '[dir]/[name]-[hash].[ext]' },
    target: 'browser',
    format: 'iife',
    minify: !isWatch,
    sourcemap: isWatch ? 'inline' : 'none',
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    throw new Error('Bundling failed');
  }
}

async function buildAll() {
  const started = performance.now();
  await rm(DIST, { recursive: true, force: true });
  await buildBundles();
  await writeManifest();
  await copyIcons();
  const ms = Math.round(performance.now() - started);
  console.log(`[osm-tools] Built Chrome extension to dist/ in ${ms}ms`);
}

await buildAll();

if (isWatch) {
  console.log('[osm-tools] Watching src/, manifest.json, package.json, and assets/ for changes...');
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRebuild = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        await buildAll();
      } catch (err) {
        console.error('[osm-tools] Build error:', err);
      }
    }, 100);
  };

  watch(join(ROOT, 'src'), { recursive: true }, scheduleRebuild);
  watch(join(ROOT, 'assets'), { recursive: true }, scheduleRebuild);
  watch(join(ROOT, 'manifest.json'), scheduleRebuild);
  watch(join(ROOT, 'package.json'), scheduleRebuild);
}
