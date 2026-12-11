import { mkdir, rm, copyFile, readdir } from 'node:fs/promises';
import { watch } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const DIST = join(ROOT, 'dist');
const isWatch = Bun.argv.includes('--watch');

async function ensureDir(dir: string) {
  await mkdir(dir, { recursive: true });
}

async function copyStatic() {
  await ensureDir(DIST);
  await ensureDir(join(DIST, 'content'));
  await ensureDir(join(DIST, 'popup'));
  await ensureDir(join(DIST, 'icons'));

  await copyFile(join(ROOT, 'manifest.json'), join(DIST, 'manifest.json'));
  await copyFile(join(ROOT, 'src/content/styles.css'), join(DIST, 'content/styles.css'));
  await copyFile(join(ROOT, 'src/popup/popup.html'), join(DIST, 'popup/popup.html'));
  await copyFile(join(ROOT, 'src/popup/popup.css'), join(DIST, 'popup/popup.css'));

  const iconsDir = join(ROOT, 'assets/icons');
  const iconFiles = await readdir(iconsDir);
  for (const file of iconFiles) {
    if (file.endsWith('.png')) {
      await copyFile(join(iconsDir, file), join(DIST, 'icons', file));
    }
  }
}

async function buildBundles() {
  const mainResult = await Bun.build({
    entrypoints: [join(ROOT, 'src/content/main.ts')],
    outdir: join(DIST, 'content'),
    target: 'browser',
    format: 'iife',
    minify: !isWatch,
    sourcemap: isWatch ? 'inline' : 'none',
  });

  if (!mainResult.success) {
    for (const log of mainResult.logs) console.error(log);
    throw new Error('Failed to build content/main.ts');
  }

  const popupResult = await Bun.build({
    entrypoints: [join(ROOT, 'src/popup/popup.ts')],
    outdir: join(DIST, 'popup'),
    target: 'browser',
    format: 'iife',
    minify: !isWatch,
    sourcemap: isWatch ? 'inline' : 'none',
  });

  if (!popupResult.success) {
    for (const log of popupResult.logs) console.error(log);
    throw new Error('Failed to build popup/popup.ts');
  }
}

async function buildAll() {
  const started = performance.now();
  await rm(DIST, { recursive: true, force: true });
  await copyStatic();
  await buildBundles();
  const ms = Math.round(performance.now() - started);
  console.log(`[osm-tools] Built Chrome extension to dist/ in ${ms}ms`);
}

await buildAll();

if (isWatch) {
  console.log('[osm-tools] Watching src/, manifest.json, and assets/ for changes...');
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
  watch(join(ROOT, 'manifest.json'), scheduleRebuild);
}
