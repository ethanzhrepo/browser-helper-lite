#!/usr/bin/env node
/**
 * Builds the English GitHub README demo video (1920x1080 @ 30fps MP4):
 *   1. Builds the extension (unless --skip-build)
 *   2. Captures live Retina frames of the real extension via Playwright (`tests/e2e/demo-video.spec.ts`)
 *   3. Composites title card, chrome shell, chapter headers, smooth camera zooms,
 *      animated cursor + click ripples, crossfades, and outro card into H.264 MP4 via ffmpeg.
 *
 * Usage:
 *   pnpm demo:video
 *   node scripts/demo-video.mjs --capture-dir /path/to/frames --out docs/demo/demo.mp4
 */
import { chromium } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const FPS = 30;
const W = 1920;
const H = 1080;
const FADE_FRAMES = 11; // ~0.37s smooth crossfade

function parseArgs(argv) {
  const opts = {
    out: path.join(ROOT, 'docs/demo/demo.mp4'),
    captureDir: undefined,
    skipBuild: false,
    keepCapture: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = path.resolve(argv[++i]);
    else if (a === '--capture-dir') opts.captureDir = path.resolve(argv[++i]);
    else if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--keep-capture') opts.keepCapture = true;
  }
  return opts;
}

/** Finds an installed Chromium binary so the script works even when Playwright's default rev differs. */
function findChromium() {
  if (process.env.CHROMIUM_PATH && existsSync(process.env.CHROMIUM_PATH)) return process.env.CHROMIUM_PATH;
  if (existsSync('/opt/pw-browsers/chromium')) return '/opt/pw-browsers/chromium';
  const cacheDir = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const candidate of [
        path.join(cacheDir, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        path.join(cacheDir, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
        path.join(cacheDir, dir, 'chrome-linux/chrome'),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function findFfmpeg() {
  for (const candidate of [process.env.FFMPEG_PATH, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return 'ffmpeg';
}

function runOrThrow(cmd, args, env = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

const dataUrl = (filePath) => `data:image/png;base64,${readFileSync(filePath).toString('base64')}`;

const ICON_URL = dataUrl(path.join(ROOT, 'public/icon/128.png'));

/** Shared CSS typography and backdrop tokens matching docs/images and docs/store. */
const BASE_CSS = `
  * { box-sizing: border-box; }
  html, body {
    margin: 0; width: ${W}px; height: ${H}px; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    color: #1b2923;
  }
`;

/** Renders a static 1920x1080 PNG via Playwright HTML/CSS. */
async function renderLayer(page, html, transparent = false) {
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}${transparent ? 'html,body{background:transparent!important;}' : ''}</style></head><body>${html}</body></html>`);
  await page.evaluate(async () => {
    await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
    await document.fonts.ready;
  });
  return page.screenshot({ type: 'png', omitBackground: transparent });
}

function windowShellHtml({ x, y, width, height, title, url, dual, siteW, panelW }) {
  return `<div style="position:relative;width:${W}px;height:${H}px">
    <div style="
      position:absolute; left:${x}px; top:${y}px; width:${width}px; height:${height}px;
      border-radius:14px; overflow:hidden; background:#ffffff;
      box-shadow: 0 0 0 1px rgba(16,32,26,.09), 0 30px 72px -18px rgba(18,38,30,.28), 0 10px 26px -10px rgba(18,38,30,.12);
    ">
      <div style="display:flex;align-items:flex-end;gap:14px;height:38px;padding:0 14px;background:#dfe4e1;">
        <div style="display:flex;gap:7px;align-self:center;margin-right:8px;">
          <i style="width:11px;height:11px;border-radius:50%;background:#c2c9c5;display:block"></i>
          <i style="width:11px;height:11px;border-radius:50%;background:#c2c9c5;display:block"></i>
          <i style="width:11px;height:11px;border-radius:50%;background:#c2c9c5;display:block"></i>
        </div>
        <div style="display:flex;align-items:center;gap:8px;width:300px;height:30px;padding:0 13px;border-radius:9px 9px 0 0;background:#fff;color:#2c3330;font-size:12.5px;font-weight:500;">
          <span style="flex:none;width:12px;height:12px;border-radius:50%;background:#b8c2bd"></span>
          <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${title}</span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;height:38px;padding:0 14px;border-bottom:1px solid #e3e6e4;background:#fff;">
        <div style="flex:1;height:26px;display:flex;align-items:center;padding:0 14px;border-radius:13px;background:#f0f2f1;color:#47504c;font-size:12.5px;">${url}</div>
        <img src="${ICON_URL}" style="width:19px;height:19px;border-radius:5px;display:block">
      </div>
      <div style="display:flex;height:${height - 76}px;background:#fff;">
        <div style="width:${siteW}px;height:100%;"></div>
        ${
          dual
            ? `<div style="width:${panelW + 1}px;height:100%;border-left:1px solid #e3e6e4;background:#fff;">
                 <div style="display:flex;align-items:center;gap:8px;height:40px;padding:0 14px;border-bottom:1px solid #eff1f0;color:#2c3330;font-size:12.5px;font-weight:600;">
                   <img src="${ICON_URL}" style="width:16px;height:16px;border-radius:4px">
                   Browser Helper Lite
                   <span style="margin-left:auto;color:#8a938f;font-size:16px;font-weight:400;">✕</span>
                 </div>
               </div>`
            : ''
        }
      </div>
    </div>
  </div>`;
}

/** Smooth cubic easing helper. */
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const easeOutCubic = (t) => 1 - Math.pow(1 - clamp01(t), 3);
const easeInOutCubic = (t) => {
  const p = clamp01(t);
  return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
};

/** Self-contained Canvas2D compositor running inside headless Chromium for GPU-accelerated crisp compositing. */
const COMPOSITOR_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: #000; overflow: hidden; }
  canvas { display: block; }
</style></head><body>
<canvas id="c" width="${W}" height="${H}"></canvas>
<script>
const W = ${W}, H = ${H};
const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d', { alpha: false });
ctx.imageSmoothingEnabled = true;
ctx.imageSmoothingQuality = 'high';

const cache = new Map();

async function loadBitmap(key, base64Data, mime) {
  const bytes = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: mime || 'image/png' });
  const bmp = await createImageBitmap(blob);
  const old = cache.get(key);
  if (old) old.close();
  cache.set(key, bmp);
  return bmp;
}

window.setAsset = async (key, base64Data, mime) => {
  await loadBitmap(key, base64Data, mime);
};

function drawBackdrop(targetCtx) {
  const grad = targetCtx.createLinearGradient(0, 0, W * 0.85, H);
  grad.addColorStop(0, '#dcebe3');
  grad.addColorStop(0.48, '#eaf1ec');
  grad.addColorStop(1, '#f4ede3');
  targetCtx.fillStyle = grad;
  targetCtx.fillRect(0, 0, W, H);

  const g1 = targetCtx.createRadialGradient(260, 240, 20, 260, 240, 620);
  g1.addColorStop(0, 'rgba(31, 111, 92, 0.095)');
  g1.addColorStop(1, 'rgba(31, 111, 92, 0)');
  targetCtx.fillStyle = g1;
  targetCtx.fillRect(0, 0, W, H);

  const g2 = targetCtx.createRadialGradient(W - 260, H - 160, 20, W - 260, H - 160, 680);
  g2.addColorStop(0, 'rgba(224, 132, 54, 0.075)');
  g2.addColorStop(1, 'rgba(224, 132, 54, 0)');
  targetCtx.fillStyle = g2;
  targetCtx.fillRect(0, 0, W, H);
}

window.clearAssets = (prefix) => {
  for (const [k, bmp] of cache.entries()) {
    if (k.startsWith(prefix)) {
      bmp.close();
      cache.delete(k);
    }
  }
};

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
function easeOutCubic(t) { const p = clamp01(t); return 1 - Math.pow(1 - p, 3); }
function easeOutBack(t) {
  const p = clamp01(t);
  const c1 = 1.45, c3 = c1 + 1;
  return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
}

function drawRoundedRect(c, x, y, w, h, r) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
}

function drawCursor(c, x, y, clickAgeMs) {
  // Subtle click ripple ring
  if (clickAgeMs >= 0 && clickAgeMs < 460) {
    const p = clickAgeMs / 460;
    const ease = 1 - Math.pow(1 - p, 3);
    const radius = 5 + 24 * ease;
    c.save();
    c.beginPath();
    c.arc(x, y, radius, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(31, 111, 92, ' + ((1 - p) * 0.65).toFixed(3) + ')';
    c.lineWidth = 2.6;
    c.stroke();
    c.fillStyle = 'rgba(31, 111, 92, ' + ((1 - p) * 0.16).toFixed(3) + ')';
    c.fill();
    c.restore();
  }
  // Crisp macOS-style pointer arrow
  c.save();
  c.translate(x, y);
  const pressScale = clickAgeMs >= 0 && clickAgeMs < 130 ? 0.92 : 1.0;
  c.scale(pressScale, pressScale);
  c.shadowColor = 'rgba(0, 0, 0, 0.30)';
  c.shadowBlur = 7;
  c.shadowOffsetX = 1.5;
  c.shadowOffsetY = 3;
  c.beginPath();
  c.moveTo(0, 0);
  c.lineTo(0, 22);
  c.lineTo(5.6, 16.8);
  c.lineTo(9.4, 24.4);
  c.lineTo(12.6, 22.8);
  c.lineTo(8.8, 15.3);
  c.lineTo(15.6, 15.1);
  c.closePath();
  c.fillStyle = '#141917';
  c.fill();
  c.shadowColor = 'transparent';
  c.lineWidth = 1.8;
  c.lineJoin = 'round';
  c.strokeStyle = '#ffffff';
  c.stroke();
  c.restore();
}

function drawTitleCard(targetCtx, tSec, iconBmp) {
  drawBackdrop(targetCtx);

  const pIcon = easeOutBack(tSec / 0.58);
  const aIcon = clamp01(tSec / 0.32);
  const pTitle = easeOutCubic((tSec - 0.14) / 0.52);
  const pSub = easeOutCubic((tSec - 0.32) / 0.52);

  targetCtx.save();
  targetCtx.textAlign = 'center';
  targetCtx.textBaseline = 'middle';

  // Brand icon
  if (iconBmp && aIcon > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = aIcon;
    const size = 94 * (0.82 + 0.18 * pIcon);
    const ix = W / 2 - size / 2;
    const iy = 336 - size / 2 + (1 - pIcon) * 14;
    targetCtx.shadowColor = 'rgba(31, 111, 92, 0.28)';
    targetCtx.shadowBlur = 32;
    targetCtx.shadowOffsetY = 12;
    drawRoundedRect(targetCtx, ix, iy, size, size, 22);
    targetCtx.fillStyle = '#1f6f5c';
    targetCtx.fill();
    targetCtx.shadowColor = 'transparent';
    targetCtx.save();
    drawRoundedRect(targetCtx, ix, iy, size, size, 22);
    targetCtx.clip();
    targetCtx.drawImage(iconBmp, ix, iy, size, size);
    targetCtx.restore();
    targetCtx.restore();
  }

  // Title
  if (pTitle > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = pTitle;
    targetCtx.fillStyle = '#1b2923';
    targetCtx.font = "700 62px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
    targetCtx.fillText('Browser Helper Lite', W / 2, 468 + (1 - pTitle) * 20);
    targetCtx.restore();
  }

  // Subtitle
  if (pSub > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = pSub;
    targetCtx.fillStyle = '#4c5f56';
    targetCtx.font = "450 26px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
    targetCtx.fillText('AI side panel for Chrome  ·  Your model, your API key', W / 2, 536 + (1 - pSub) * 18);
    targetCtx.restore();
  }

  // Three feature pills
  const pills = ['Read & compare pages', 'Act on sites with approval', '18 built-in skills · BYOK'];
  targetCtx.font = "600 18px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
  const widths = pills.map((label) => targetCtx.measureText(label).width + 44);
  const gap = 16;
  const totalW = widths.reduce((a, b) => a + b, 0) + gap * (pills.length - 1);
  let px = W / 2 - totalW / 2;
  const py = 620;
  for (let i = 0; i < pills.length; i++) {
    const p = easeOutCubic((tSec - (0.56 + i * 0.14)) / 0.45);
    const pw = widths[i];
    if (p > 0) {
      targetCtx.save();
      targetCtx.globalAlpha = p;
      const yOff = (1 - p) * 16;
      targetCtx.shadowColor = 'rgba(18, 38, 30, 0.08)';
      targetCtx.shadowBlur = 18;
      targetCtx.shadowOffsetY = 6;
      drawRoundedRect(targetCtx, px, py - 24 + yOff, pw, 48, 24);
      targetCtx.fillStyle = 'rgba(255, 255, 255, 0.88)';
      targetCtx.fill();
      targetCtx.shadowColor = 'transparent';
      targetCtx.lineWidth = 1.2;
      targetCtx.strokeStyle = 'rgba(31, 111, 92, 0.20)';
      targetCtx.stroke();
      // Accent dot
      targetCtx.beginPath();
      targetCtx.arc(px + 18, py + yOff, 4, 0, Math.PI * 2);
      targetCtx.fillStyle = '#1f6f5c';
      targetCtx.fill();
      targetCtx.fillStyle = '#1f362c';
      targetCtx.textAlign = 'left';
      targetCtx.fillText(pills[i], px + 30, py + 1 + yOff);
      targetCtx.restore();
    }
    px += pw + gap;
  }

  targetCtx.restore();
}

function drawOutroCard(targetCtx, tSec, iconBmp, badgeBmp) {
  drawBackdrop(targetCtx);

  const pIcon = easeOutBack(tSec / 0.55);
  const aIcon = clamp01(tSec / 0.30);
  const pTitle = easeOutCubic((tSec - 0.12) / 0.48);
  const pSub = easeOutCubic((tSec - 0.26) / 0.48);
  const pCta = easeOutCubic((tSec - 0.45) / 0.50);

  targetCtx.save();
  targetCtx.textAlign = 'center';
  targetCtx.textBaseline = 'middle';

  if (iconBmp && aIcon > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = aIcon;
    const size = 84 * (0.84 + 0.16 * pIcon);
    const ix = W / 2 - size / 2;
    const iy = 290 - size / 2 + (1 - pIcon) * 14;
    targetCtx.shadowColor = 'rgba(31, 111, 92, 0.28)';
    targetCtx.shadowBlur = 28;
    targetCtx.shadowOffsetY = 10;
    drawRoundedRect(targetCtx, ix, iy, size, size, 20);
    targetCtx.fillStyle = '#1f6f5c';
    targetCtx.fill();
    targetCtx.shadowColor = 'transparent';
    targetCtx.save();
    drawRoundedRect(targetCtx, ix, iy, size, size, 20);
    targetCtx.clip();
    targetCtx.drawImage(iconBmp, ix, iy, size, size);
    targetCtx.restore();
    targetCtx.restore();
  }

  if (pTitle > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = pTitle;
    targetCtx.fillStyle = '#1b2923';
    targetCtx.font = "700 54px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
    targetCtx.fillText('Browser Helper Lite', W / 2, 408 + (1 - pTitle) * 18);
    targetCtx.restore();
  }

  if (pSub > 0) {
    targetCtx.save();
    targetCtx.globalAlpha = pSub;
    targetCtx.fillStyle = '#4c5f56';
    targetCtx.font = "450 24px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
    targetCtx.fillText('Local-first  ·  Open source (Apache-2.0)  ·  No server of its own', W / 2, 470 + (1 - pSub) * 16);
    targetCtx.restore();
  }

  if (pCta > 0) {
    const yOff = (1 - pCta) * 18;
    targetCtx.save();
    targetCtx.globalAlpha = pCta;

    // Chrome Web Store badge with soft rounded corners and subtle border
    if (badgeBmp) {
      const bw = 248;
      const bh = (badgeBmp.height / badgeBmp.width) * bw;
      const bx = W / 2 - bw / 2;
      const by = 540 + yOff;
      targetCtx.save();
      targetCtx.shadowColor = 'rgba(18, 38, 30, 0.14)';
      targetCtx.shadowBlur = 22;
      targetCtx.shadowOffsetY = 8;
      drawRoundedRect(targetCtx, bx, by, bw, bh, 11);
      targetCtx.fillStyle = '#ffffff';
      targetCtx.fill();
      targetCtx.shadowColor = 'transparent';
      targetCtx.save();
      drawRoundedRect(targetCtx, bx, by, bw, bh, 11);
      targetCtx.clip();
      targetCtx.drawImage(badgeBmp, bx, by, bw, bh);
      targetCtx.restore();
      drawRoundedRect(targetCtx, bx, by, bw, bh, 11);
      targetCtx.lineWidth = 1;
      targetCtx.strokeStyle = 'rgba(18, 38, 30, 0.10)';
      targetCtx.stroke();
      targetCtx.restore();
    }

    // GitHub repo pill
    const repo = 'github.com/ethanzhrepo/browser-helper-lite';
    targetCtx.font = "500 19px ui-monospace, 'SF Mono', Menlo, Monaco, monospace";
    const rw = targetCtx.measureText(repo).width + 44;
    const rx = W / 2 - rw / 2;
    const ry = 656 + yOff;
    drawRoundedRect(targetCtx, rx, ry, rw, 44, 22);
    targetCtx.fillStyle = 'rgba(255, 255, 255, 0.88)';
    targetCtx.fill();
    targetCtx.lineWidth = 1.2;
    targetCtx.strokeStyle = 'rgba(31, 111, 92, 0.22)';
    targetCtx.stroke();
    targetCtx.fillStyle = '#1f6f5c';
    targetCtx.fillText(repo, W / 2, ry + 23);

    targetCtx.restore();
  }
  targetCtx.restore();
}

function drawHeader(targetCtx, copy, alpha, yOffset) {
  if (!copy || alpha <= 0.01) return;
  const dy = yOffset || 0;
  targetCtx.save();
  targetCtx.globalAlpha = alpha;
  targetCtx.textAlign = 'center';
  targetCtx.textBaseline = 'middle';

  // Eyebrow pill
  const label = copy.eyebrow.toUpperCase();
  targetCtx.font = "700 12.5px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
  const spaced = label.split('').join('\u200A');
  const pillW = targetCtx.measureText(spaced).width + 32;
  const pillH = 28;
  const pillX = W / 2 - pillW / 2;
  const pillY = 44 + dy;
  drawRoundedRect(targetCtx, pillX, pillY, pillW, pillH, 14);
  targetCtx.fillStyle = 'rgba(31, 111, 92, 0.11)';
  targetCtx.fill();
  targetCtx.lineWidth = 1;
  targetCtx.strokeStyle = 'rgba(31, 111, 92, 0.20)';
  targetCtx.stroke();
  targetCtx.fillStyle = '#1f6f5c';
  targetCtx.fillText(spaced, W / 2, pillY + pillH / 2 + 0.5);

  // Main headline
  targetCtx.fillStyle = '#1b2923';
  targetCtx.font = "700 32px -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif";
  targetCtx.fillText(copy.headline, W / 2, 108 + dy);
  targetCtx.restore();
}

function drawSceneFrame(targetCtx, spec) {
  drawBackdrop(targetCtx);

  const cam = spec.camera || { scale: 1, focusX: W / 2, focusY: H / 2, targetX: W / 2, targetY: H / 2 };

  targetCtx.save();
  if (cam.scale !== 1) {
    targetCtx.translate(cam.targetX, cam.targetY);
    targetCtx.scale(cam.scale, cam.scale);
    targetCtx.translate(-cam.focusX, -cam.focusY);
  }

  // Static window shell (drop shadow + chrome + tab + url bar + side header)
  const shell = cache.get(spec.shellKey);
  if (shell) targetCtx.drawImage(shell, 0, 0, W, H);

  // Clip live surfaces to the window's rounded bottom corners
  targetCtx.save();
  drawRoundedRect(targetCtx, spec.winX, spec.winY, spec.winW, spec.winH, 14);
  targetCtx.clip();

  const siteBmp = cache.get(spec.siteKey);
  if (siteBmp) {
    targetCtx.drawImage(siteBmp, spec.siteRect.x, spec.siteRect.y, spec.siteRect.w, spec.siteRect.h);
  }
  if (spec.panelKey && spec.panelRect) {
    const panelBmp = cache.get(spec.panelKey);
    if (panelBmp) {
      targetCtx.drawImage(panelBmp, spec.panelRect.x, spec.panelRect.y, spec.panelRect.w, spec.panelRect.h);
    }
  }
  targetCtx.restore();

  // Virtual cursor + click ripple
  if (spec.cursor && spec.cursor.visible) {
    const rect = spec.cursor.surface === 'panel' && spec.panelRect ? spec.panelRect : spec.siteRect;
    drawCursor(targetCtx, rect.x + spec.cursor.x, rect.y + spec.cursor.y, spec.cursor.clickAgeMs);
  }

  targetCtx.restore();

  // Subtle peripheral vignette during spotlight zoom
  if (cam.vignette > 0.001) {
    const grad = targetCtx.createRadialGradient(W * 0.56, H * 0.54, H * 0.34, W * 0.5, H * 0.5, W * 0.65);
    grad.addColorStop(0, 'rgba(15, 28, 22, 0)');
    grad.addColorStop(1, 'rgba(15, 28, 22, ' + (cam.vignette * 0.16).toFixed(3) + ')');
    targetCtx.fillStyle = grad;
    targetCtx.fillRect(0, 0, W, H);
  }

  // Top chapter header drawn crisply in Canvas2D (fades smoothly out during zoom)
  drawHeader(targetCtx, spec.header, spec.headerAlpha, spec.headerYOffset);
  drawHeader(targetCtx, spec.nextHeader, spec.nextHeaderAlpha, spec.nextHeaderYOffset);
}

const offA = document.createElement('canvas');
offA.width = W; offA.height = H;
const ctxA = offA.getContext('2d', { alpha: false });
ctxA.imageSmoothingEnabled = true; ctxA.imageSmoothingQuality = 'high';

const offB = document.createElement('canvas');
offB.width = W; offB.height = H;
const ctxB = offB.getContext('2d', { alpha: false });
ctxB.imageSmoothingEnabled = true; ctxB.imageSmoothingQuality = 'high';

function renderOne(targetCtx, item) {
  if (item.kind === 'intro') drawTitleCard(targetCtx, item.tSec, cache.get('icon'));
  else if (item.kind === 'outro') drawOutroCard(targetCtx, item.tSec, cache.get('icon'), cache.get('badge'));
  else drawSceneFrame(targetCtx, item);
}

window.renderComposite = (primary, secondary, blend, progress) => {
  if (!secondary || blend <= 0) {
    renderOne(ctx, primary);
  } else {
    renderOne(ctxA, primary);
    renderOne(ctxB, secondary);
    ctx.drawImage(offA, 0, 0);
    ctx.save();
    ctx.globalAlpha = blend;
    ctx.drawImage(offB, 0, 0);
    ctx.restore();
  }
  // Minimal 3px bottom progress hairline
  if (progress > 0) {
    ctx.fillStyle = 'rgba(31, 111, 92, 0.14)';
    ctx.fillRect(0, H - 4, W, 4);
    ctx.fillStyle = 'rgba(31, 111, 92, 0.65)';
    ctx.fillRect(0, H - 4, Math.round(W * progress), 4);
  }
  return canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
};
</script></body></html>`;

/** Layout calculator matching tests/e2e/demo-video.spec.ts viewports. */
function sceneLayout(meta) {
  const dual = meta.kind === 'dual';
  const siteW = meta.siteSize.width;
  const siteH = meta.siteSize.height;
  const panelW = dual ? meta.panelSize.width : 0;
  const panelH = dual ? meta.panelSize.height : 0;
  const winW = dual ? siteW + 1 + panelW : siteW;
  const winH = siteH + 76;
  const winX = Math.round((W - winW) / 2);
  const winY = 164;
  return {
    dual,
    winX,
    winY,
    winW,
    winH,
    siteW,
    panelW,
    siteRect: { x: winX, y: winY + 76, w: siteW, h: siteH },
    panelRect: dual ? { x: winX + siteW + 1, y: winY + 76 + 40, w: panelW, h: panelH } : undefined,
  };
}

/** Finds the latest captured frame at or before timestamp tMs. */
function frameAt(frames, tMs) {
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].t <= tMs) lo = mid;
    else hi = mid - 1;
  }
  return frames[lo];
}

/** Smoothly animates camera zoom and header visibility for each scene. */
function computeSceneDynamics(sceneId, meta, tMs) {
  let scale = 1;
  let focusX = W / 2;
  let focusY = H / 2;
  let targetX = W / 2;
  let targetY = H / 2;
  let vignette = 0;
  let header = HEADERS[sceneId];
  let headerAlpha = 1;
  let headerYOffset = 0;
  let nextHeader = undefined;
  let nextHeaderAlpha = 0;
  let nextHeaderYOffset = 0;

  if (sceneId === 'agent') {
    const shown = meta.cues.find((c) => c.name === 'approval-shown');
    const denied = meta.cues.find((c) => c.name === 'approval-denied');
    if (shown) {
      const zoomInStart = shown.t;
      const zoomInDur = 850;
      const zoomOutStart = denied ? denied.t + 360 : meta.durationMs - 1400;
      const zoomOutDur = 760;
      let z = 0;
      if (tMs >= zoomInStart && tMs < zoomOutStart) {
        z = easeInOutCubic((tMs - zoomInStart) / zoomInDur);
      } else if (tMs >= zoomOutStart) {
        z = 1 - easeInOutCubic((tMs - zoomOutStart) / zoomOutDur);
      }
      if (z > 0.001) {
        scale = 1 + 0.25 * z;
        // Frame both the cart + orange "Place order" button and the red approval card cleanly.
        focusX = W / 2 + (1110 - W / 2) * z;
        focusY = H / 2 + (545 - H / 2) * z;
        targetX = W / 2;
        targetY = H / 2 + 16 * z;
        vignette = z;
        headerAlpha = clamp01(1 - z * 1.4);
        headerYOffset = -14 * z;
      }
    }
  } else if (sceneId === 'settings') {
    const sw = meta.cues.find((c) => c.name === 'settings-skills');
    if (sw && tMs >= sw.t) {
      const p = easeOutCubic((tMs - sw.t) / 420);
      headerAlpha = 1 - p;
      headerYOffset = -10 * p;
      nextHeader = HEADERS['settings-skills'];
      nextHeaderAlpha = p;
      nextHeaderYOffset = 10 * (1 - p);
    }
  }

  return {
    camera: { scale, focusX, focusY, targetX, targetY, vignette },
    header,
    headerAlpha,
    headerYOffset,
    nextHeader,
    nextHeaderAlpha,
    nextHeaderYOffset,
  };
}

const HEADERS = {
  chat: { eyebrow: '01 · Read & compare', headline: 'Ask about the page you are reading' },
  agent: { eyebrow: '02 · Acts on sites — you stay in control', headline: 'Searches, compares, adds to cart — pauses before paying' },
  skills: { eyebrow: '03 · Built-in Agent Skills', headline: 'Type / to run 18 built-in skills — or write your own' },
  settings: { eyebrow: '04 · Your model, your API key', headline: 'Connect OpenAI, Claude, Gemini, DeepSeek, or local Ollama' },
  'settings-skills': { eyebrow: '04 · 18 Built-in Skills', headline: 'Inspect, toggle, export, or install skills from GitHub' },
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chromiumPath = findChromium();
  if (!chromiumPath) {
    throw new Error('Could not find Chromium. Set CHROMIUM_PATH or run `pnpm exec playwright install chromium`.');
  }

  let captureDir = opts.captureDir;
  let tempDir;
  if (!captureDir) {
    if (!opts.skipBuild) {
      console.log('→ Building extension (E2E_GRANT_ALL_HOSTS=true wxt build)...');
      runOrThrow('pnpm', ['exec', 'wxt', 'build'], { E2E_GRANT_ALL_HOSTS: 'true' });
    }
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'bhl-demo-'));
    captureDir = tempDir;
    console.log(`→ Capturing live extension scenes to ${captureDir}...`);
    runOrThrow('pnpm', ['exec', 'playwright', 'test', 'demo-video'], {
      CHROMIUM_PATH: chromiumPath,
      DEMO_VIDEO_DIR: captureDir,
    });
  }

  const sceneIds = ['chat', 'agent', 'skills', 'settings'];
  const scenes = sceneIds.map((id) => {
    const dir = path.join(captureDir, id);
    const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    return { id, dir, meta, layout: sceneLayout(meta) };
  });

  // Build ordered timeline segments with smooth crossfades.
  const segments = [
    { kind: 'intro', frames: Math.round(3.6 * FPS) },
    ...scenes.map((s) => ({
      kind: 'scene',
      scene: s,
      frames: Math.max(1, Math.round((s.meta.durationMs / 1000) * FPS)),
    })),
    { kind: 'outro', frames: Math.round(4.0 * FPS) },
  ];

  // Calculate timeline offsets with FADE_FRAMES overlap between consecutive segments.
  let cursorFrame = 0;
  for (let i = 0; i < segments.length; i++) {
    segments[i].start = cursorFrame;
    segments[i].end = cursorFrame + segments[i].frames;
    cursorFrame = segments[i].end - (i < segments.length - 1 ? FADE_FRAMES : 0);
  }
  const totalFrames = segments.at(-1).end;
  console.log(`→ Compositing ${totalFrames} frames (${(totalFrames / FPS).toFixed(1)}s @ ${FPS}fps) to ${path.relative(ROOT, opts.out)}...`);

  mkdirSync(path.dirname(opts.out), { recursive: true });

  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ['--window-size=1960,1140'],
  });
  try {
    // 1. Pre-render crisp HTML/CSS static window shells (shadows, tabs, address bars).
    const layerPage = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });

    const assets = new Map();
    assets.set('icon', readFileSync(path.join(ROOT, 'public/icon/128.png')));
    assets.set('badge', readFileSync(path.join(ROOT, 'docs/images/chrome-web-store-badge.png')));

    for (const s of scenes) {
      const l = s.layout;
      assets.set(
        `shell-${s.id}`,
        await renderLayer(
          layerPage,
          windowShellHtml({
            x: l.winX,
            y: l.winY,
            width: l.winW,
            height: l.winH,
            title: s.meta.title,
            url: s.meta.url,
            dual: l.dual,
            siteW: l.siteW,
            panelW: l.panelW,
          }),
          true,
        ),
      );
    }
    await layerPage.close();

    // 2. Open Canvas2D compositor page and upload static assets.
    const compPage = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
    await compPage.setContent(COMPOSITOR_HTML);
    for (const [key, buf] of assets.entries()) {
      await compPage.evaluate(([k, b64]) => window.setAsset(k, b64), [key, buf.toString('base64')]);
    }

    // 3. Start ffmpeg encoding H.264 High Profile, yuv420p, +faststart directly from stdin PNG pipe.
    const ffmpeg = spawn(
      findFfmpeg(),
      [
        '-y',
        '-f', 'image2pipe',
        '-vcodec', 'png',
        '-framerate', String(FPS),
        '-i', '-',
        '-c:v', 'libx264',
        '-profile:v', 'high',
        '-level:v', '4.1',
        '-pix_fmt', 'yuv420p',
        '-crf', '19',
        '-preset', 'slow',
        '-movflags', '+faststart',
        opts.out,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let ffmpegErr = '';
    ffmpeg.stderr.on('data', (chunk) => {
      ffmpegErr += chunk.toString();
    });
    const ffmpegDone = new Promise((resolve, reject) => {
      ffmpeg.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with ${code}:\n${ffmpegErr}`));
      });
    });

    // Track last uploaded frame path per slot so identical frames are never re-uploaded.
    const uploaded = new Map();
    async function ensureFrame(slot, filePath) {
      if (uploaded.get(slot) === filePath) return;
      const buf = await readFile(filePath);
      const mime = filePath.endsWith('.jpg') || filePath.endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
      await compPage.evaluate(([k, b64, m]) => window.setAsset(k, b64, m), [slot, buf.toString('base64'), mime]);
      uploaded.set(slot, filePath);
    }

    async function buildRenderItem(seg, localFrame, slotPrefix) {
      if (seg.kind === 'intro' || seg.kind === 'outro') {
        return { kind: seg.kind, tSec: localFrame / FPS };
      }
      const { id, dir, meta, layout } = seg.scene;
      const tMs = Math.min(meta.durationMs, Math.round((localFrame / FPS) * 1000));
      const frame = frameAt(meta.frames, tMs);
      const siteSlot = `${slotPrefix}-site`;
      const panelSlot = `${slotPrefix}-panel`;
      await ensureFrame(siteSlot, path.join(dir, frame.site));
      if (frame.panel) await ensureFrame(panelSlot, path.join(dir, frame.panel));

      const dyn = computeSceneDynamics(id, meta, tMs);
      const clickAgeMs = frame.cursor.clickAt >= 0 ? tMs - frame.cursor.clickAt : -1;
      return {
        kind: 'scene',
        shellKey: `shell-${id}`,
        siteKey: siteSlot,
        panelKey: frame.panel ? panelSlot : undefined,
        winX: layout.winX,
        winY: layout.winY,
        winW: layout.winW,
        winH: layout.winH,
        siteRect: layout.siteRect,
        panelRect: layout.panelRect,
        cursor: { ...frame.cursor, clickAgeMs },
        ...dyn,
      };
    }

    // 4. Stream all frames cleanly into ffmpeg!
    const t0 = performance.now();
    for (let f = 0; f < totalFrames; f++) {
      const active = [];
      for (const seg of segments) {
        if (f >= seg.start && f < seg.end) active.push(seg);
      }
      const segA = active[0];
      const segB = active[1];
      const itemA = await buildRenderItem(segA, f - segA.start, 'slotA');
      let itemB = null;
      let blend = 0;
      if (segB) {
        itemB = await buildRenderItem(segB, f - segB.start, 'slotB');
        const p = (f - segB.start + 1) / (FADE_FRAMES + 1);
        blend = easeInOutCubic(p);
      }
      const progress = f / Math.max(1, totalFrames - 1);
      const b64 = await compPage.evaluate(([a, b, bl, pr]) => window.renderComposite(a, b, bl, pr), [itemA, itemB, blend, progress]);
      const pngBuf = Buffer.from(b64, 'base64');
      if (!ffmpeg.stdin.write(pngBuf)) {
        await new Promise((resolve) => ffmpeg.stdin.once('drain', resolve));
      }
      if ((f + 1) % 150 === 0 || f === totalFrames - 1) {
        const pct = Math.round(((f + 1) / totalFrames) * 100);
        const sec = ((performance.now() - t0) / 1000).toFixed(1);
        console.log(`  [${pct}%] frame ${f + 1}/${totalFrames} (${sec}s)`);
      }
    }

    ffmpeg.stdin.end();
    await ffmpegDone;
    await compPage.close();
  } finally {
    await browser.close();
    if (tempDir && !opts.keepCapture) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const sizeMB = (statSync(opts.out).size / (1024 * 1024)).toFixed(2);
  console.log(`✓ Demo video written to ${path.relative(ROOT, opts.out)} (${sizeMB} MB, ${(totalFrames / FPS).toFixed(1)}s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
