// Renders film.html frame by frame with Playwright/Chromium and pipes the frames to ffmpeg.
//   node render.mjs stills wide 1,5,12      -> out/still-wide-<t>.png
//   node render.mjs video wide              -> out/picture-wide.mp4 (no audio; mux.sh adds the score)
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [mode, aspect = 'wide', list = ''] = process.argv.slice(2);
const out = join(here, 'out');
mkdirSync(out, { recursive: true });
const [W, H] = aspect === 'tall' ? [1080, 1920] : [1920, 1080];
const FPS = 30;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
await page.goto(`file://${join(here, 'film.html')}?aspect=${aspect}`);
await page.evaluate(() => window.READY);
const frame = async (t) => {
  const b64 = await page.evaluate((t) => { window.draw(t); return document.getElementById('c').toDataURL('image/png').slice(22); }, t);
  return Buffer.from(b64, 'base64');
};

if (mode === 'stills') {
  for (const t of list.split(',').map(Number)) writeFileSync(join(out, `still-${aspect}-${t.toFixed(1).padStart(5, '0')}.png`), await frame(t));
} else if (mode === 'poster') {
  writeFileSync(join(out, `poster-${aspect}.png`), await frame(Number(list || 47.5)));
} else {
  const duration = await page.evaluate(() => window.DURATION);
  const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-tune', 'film', join(out, `picture-${aspect}.mp4`)], { stdio: ['pipe', 'inherit', 'inherit'] });
  const n = Math.round(duration * FPS);
  for (let i = 0; i < n; i++) {
    const buf = await frame(i / FPS);
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (i % 150 === 0) console.log(`${aspect} ${i}/${n}`);
  }
  ff.stdin.end();
  await new Promise((r) => ff.on('close', r));
}
await browser.close();
