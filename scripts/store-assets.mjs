// Builds the Chrome Web Store images from the README screenshots:
// 1280×800 screenshots with a caption, and the 440×280 small promo tile.
// Run `pnpm screenshots` first to refresh docs/images, then `pnpm store:assets`.
// The store wants JPEG or 24-bit PNG without alpha, so every image is opaque.
import { chromium } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'docs/store');
const BRAND = '#1f6f5c';
const BACKDROP = 'linear-gradient(160deg, #e3efe9, #f3eee6)';
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
// The README screenshots put the browser window on a backdrop, 36px 40px 40px
// at 1x (tests/e2e/readme-screenshots.spec.ts), taken at 2x. Cut it off so the
// window sits on this page's backdrop without a seam.
const WINDOW_INSET = 'inset(72px 80px 80px 80px)';

const SCREENSHOTS = [
  { file: 'agent.png', caption: 'Acts on sites you allow, and asks before anything risky' },
  { file: 'chat.png', caption: 'Ask about the page you are reading' },
  { file: 'settings.png', caption: 'Your model, your API key' },
];

const dataUrl = async (file) => `data:image/png;base64,${(await readFile(file)).toString('base64')}`;

// A fresh page per image: resizing a page and shooting it at once can catch the old layout.
async function render(browser, viewport, html, file) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; width: ${viewport.width}px; height: ${viewport.height}px; overflow: hidden; background: ${BACKDROP}; font-family: ${FONT}; }
  </style></head><body>${html}</body></html>`);
  await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode())));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(OUT, file) });
  await page.close();
}

// Any Chromium will do: CHROMIUM_PATH, else the installed Google Chrome.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chrome' });
await mkdir(OUT, { recursive: true });

for (const [i, shot] of SCREENSHOTS.entries()) {
  const src = await dataUrl(path.join(ROOT, 'docs/images', shot.file));
  await render(
    browser,
    { width: 1280, height: 800 },
    `<div style="height:800px;display:flex;flex-direction:column;align-items:center;box-sizing:border-box;padding:36px 32px 0">
      <div style="font-size:34px;font-weight:700;color:#1d2a25;letter-spacing:-.01em;margin-bottom:26px">${shot.caption}</div>
      <img src="${src}" style="object-view-box:${WINDOW_INSET};height:660px;width:auto;max-width:1216px;object-fit:contain;border-radius:9px;box-shadow:0 0 0 1px rgba(0,0,0,.08),0 18px 44px -12px rgba(20,40,32,.35)">
    </div>`,
    `screenshot-${i + 1}-${path.parse(shot.file).name}.png`,
  );
}

const icon = await dataUrl(path.join(ROOT, 'public/icon/128.png'));
await render(
  browser,
  { width: 440, height: 280 },
  `<div style="height:280px;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:14px;background:${BRAND};color:#fff;text-align:center">
    <img src="${icon}" width="76" height="76" style="border-radius:18px;box-shadow:0 0 0 2px rgba(255,255,255,.35)">
    <div style="font-size:30px;font-weight:700;letter-spacing:-.01em">Browser Helper Lite</div>
    <div style="font-size:17px;opacity:.9">AI side panel · your own model and key</div>
  </div>`,
  'promo-small-440x280.png',
);

await browser.close();
console.log(`Store images written to ${path.relative(ROOT, OUT)}/`);
