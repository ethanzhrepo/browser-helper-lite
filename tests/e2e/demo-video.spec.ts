import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launch, patchSettings, seed, tabIdOf } from './helpers';
import { indexOf, MOCK_KEY, readTurn, say, startMockServer, type ChatMessage } from './mock-llm-server';

/**
 * Captures live, synchronized Retina frames of the real extension for the
 * README demo video (`pnpm demo:video`). Skipped unless DEMO_VIDEO_DIR is set.
 */
const OUT = process.env.DEMO_VIDEO_DIR;

const STORE = 'http://kestrel-supply.example/cables';
const PRODUCT = 'http://kestrel-supply.example/tern-usb-c-cable';
const GUIDE = 'http://brewline.example/espresso-for-beginners';

/** Viewports sized to fit cleanly inside a 1920x1080 frame with top captions. */
const SITE = { width: 1059, height: 780 };
/** Chrome draws a 40px header above the panel (40 + 740 = 780). */
const PANEL = { width: 440, height: 740 };
const SETTINGS = { width: 1120, height: 780 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const cable = (name: string, details: string, rating: string, reviews: string, price: string, color: string, braided: boolean) => ({
  name,
  details,
  rating,
  reviews,
  price,
  color,
  braided,
});

const CABLES = [
  cable('Tern Braided USB-C Cable', 'Braided nylon · 2 m · 100 W', '4.8', '2,314', '$12.99', '#2f6f5e', true),
  cable('Loop Basic USB-C Cable', 'PVC · 1 m · 60 W', '4.1', '884', '$6.49', '#9aa3ab', false),
  cable('Strand Pro Braided USB-C', 'Braided nylon · 1 m · 240 W', '4.6', '1,027', '$18.50', '#3f4a8a', true),
  cable('Arc Braided USB-C Cable', 'Braided nylon · 1 m · 60 W', '4.3', '412', '$9.99', '#b5523b', true),
  cable('Loop Basic USB-C, 2-pack', 'PVC · 2 m · 60 W', '4.0', '1,530', '$10.99', '#c9ccd1', false),
  cable('Strand Braided USB-C, 3 m', 'Braided nylon · 3 m · 100 W', '4.5', '655', '$16.99', '#24313b', true),
];

const STORE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>USB-C cables – Kestrel Supply</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: #1d2329; background: #f6f7f9; }
  header { display: flex; align-items: center; gap: 28px; padding: 14px 28px; background: #14324a; color: #fff; }
  .logo { font-weight: 700; font-size: 18px; letter-spacing: .2px; }
  nav { display: flex; gap: 18px; color: #c4d3df; font-size: 13px; }
  .cart-link { margin-left: auto; font-size: 13px; color: #c4d3df; }
  form { display: flex; gap: 8px; padding: 18px 28px 6px; }
  form input { flex: 1; max-width: 540px; padding: 9px 12px; border: 1px solid #c8cfd6; border-radius: 8px; font: inherit; background: #fff; }
  form button { padding: 9px 16px; border: 0; border-radius: 8px; background: #14324a; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  main { display: grid; grid-template-columns: 1fr 240px; gap: 20px; padding: 12px 28px 24px; }
  h1 { font-size: 17px; margin: 4px 0 12px; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .card { background: #fff; border: 1px solid #e3e7eb; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 4px; transition: box-shadow .18s ease; }
  .thumb { height: 86px; border-radius: 8px; background: #eef1f4; display: grid; place-items: center; margin-bottom: 6px; }
  .name { font-weight: 600; font-size: 13.5px; }
  .details { color: #5b6670; font-size: 12px; }
  .rating { color: #b7791f; font-size: 12px; }
  .rating span { color: #5b6670; }
  .row { display: flex; align-items: center; justify-content: space-between; margin-top: 6px; }
  .price { font-weight: 700; font-size: 15px; }
  .card button { padding: 6px 10px; border: 1px solid #14324a; border-radius: 7px; background: #fff; color: #14324a; font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
  aside { background: #fff; border: 1px solid #e3e7eb; border-radius: 12px; padding: 14px; align-self: start; }
  aside h2 { font-size: 15px; margin: 0 0 10px; }
  .line { display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; padding: 6px 0; border-bottom: 1px solid #eef1f4; }
  .muted { color: #5b6670; }
  #place { width: 100%; margin-top: 12px; padding: 10px; border: 0; border-radius: 8px; background: #e07a1f; color: #fff; font: inherit; font-weight: 700; cursor: pointer; transition: background .2s ease; }
  #place:disabled { background: #e3e7eb; color: #8a949c; cursor: default; }
</style></head>
<body>
<header><span class="logo">Kestrel Supply</span><nav><span>Cables</span><span>Chargers</span><span>Audio</span><span>Deals</span></nav><span class="cart-link" id="cart-count">Cart (0)</span></header>
<form id="search"><input name="q" placeholder="Search products"><button>Search</button></form>
<main>
  <section><h1 id="heading">Popular in cables</h1><div class="grid" id="results"></div></section>
  <aside><h2>Your cart</h2><div id="lines"><p class="muted">Your cart is empty.</p></div>
    <div class="line"><span class="muted">Shipping</span><span>Free</span></div>
    <div class="line"><strong>Subtotal</strong><strong id="subtotal">$0.00</strong></div>
    <button id="place" disabled>Place order</button></aside>
</main>
<script>
  const cables = ${JSON.stringify(CABLES)};
  const cart = [];
  const thumb = (c) => '<svg width="120" height="66" viewBox="0 0 120 70" fill="none"><path d="M14 52 C 34 8, 60 8, 60 35 S 88 62, 106 18" stroke="' + c.color + '" stroke-width="' + (c.braided ? 7 : 5) + '" stroke-linecap="round"' + (c.braided ? ' stroke-dasharray="2 3"' : '') + '/><rect x="2" y="47" width="18" height="12" rx="3" fill="#59636c"/><rect x="100" y="8" width="18" height="12" rx="3" fill="#59636c"/></svg>';
  function render(list) {
    document.getElementById('results').innerHTML = list.map((c, i) =>
      '<div class="card"><div class="thumb">' + thumb(c) + '</div><div class="name">' + c.name + '</div><div class="details">' + c.details + '</div>' +
      '<div class="rating">★★★★★ ' + c.rating + ' <span>(' + c.reviews + ')</span></div>' +
      '<div class="row"><span class="price">' + c.price + '</span><button data-i="' + i + '" aria-label="Add ' + c.name + ' to cart">Add to cart</button></div></div>').join('');
    for (const button of document.querySelectorAll('.card button')) {
      button.addEventListener('click', () => { cart.push(list[Number(button.dataset.i)]); renderCart(); });
    }
  }
  function renderCart() {
    document.getElementById('lines').innerHTML = cart.map((c) => '<div class="line"><span>' + c.name + '</span><span>' + c.price + '</span></div>').join('');
    const total = cart.reduce((sum, c) => sum + Number(c.price.slice(1)), 0);
    document.getElementById('subtotal').textContent = '$' + total.toFixed(2);
    document.getElementById('cart-count').textContent = 'Cart (' + cart.length + ')';
    document.getElementById('place').disabled = cart.length === 0;
  }
  render(cables.slice(1, 4));
  document.getElementById('search').addEventListener('submit', (event) => {
    event.preventDefault();
    const words = new FormData(event.target).get('q').toLowerCase().split(/\\s+/).filter((w) => w !== 'usb-c' && w !== 'cable');
    document.getElementById('heading').textContent = 'Results for “' + new FormData(event.target).get('q') + '”';
    render(cables.filter((c) => words.every((w) => (c.name + c.details).toLowerCase().includes(w))).concat(cables.filter((c) => !c.braided)));
  });
</script></body></html>`;

const PRODUCT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Tern Braided USB-C Cable – Kestrel Supply</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; color: #1d2329; background: #f6f7f9; }
  header { display: flex; align-items: center; gap: 28px; padding: 14px 28px; background: #14324a; color: #fff; }
  .logo { font-weight: 700; font-size: 18px; letter-spacing: .2px; }
  nav { display: flex; gap: 18px; color: #c4d3df; font-size: 13px; }
  .cart-link { margin-left: auto; font-size: 13px; color: #c4d3df; }
  .crumb { padding: 16px 36px 0; font-size: 12.5px; color: #67737e; }
  main { display: grid; grid-template-columns: 390px 1fr; gap: 34px; padding: 18px 36px 32px; max-width: 1020px; }
  .hero { background: #fff; border: 1px solid #e3e7eb; border-radius: 16px; height: 340px; display: grid; place-items: center; }
  .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; background: #e3efe9; color: #1f6f5c; font-size: 12px; font-weight: 600; margin-bottom: 10px; }
  h1 { font-size: 26px; line-height: 1.2; margin: 0 0 8px; }
  .rating { color: #b7791f; font-size: 14px; margin-bottom: 16px; }
  .rating span { color: #5b6670; margin-left: 4px; }
  .price-box { display: flex; align-items: baseline; gap: 10px; margin-bottom: 18px; }
  .price { font-size: 30px; font-weight: 700; color: #14324a; }
  .ship { font-size: 13px; color: #1f6f5c; font-weight: 600; }
  .specs { background: #fff; border: 1px solid #e3e7eb; border-radius: 12px; padding: 14px 18px; margin: 16px 0 20px; }
  .specs h3 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: #67737e; }
  .specs ul { margin: 0; padding-left: 18px; color: #39444e; display: grid; gap: 5px; }
  .actions { display: flex; gap: 10px; }
  .btn-primary { padding: 11px 22px; border: 0; border-radius: 9px; background: #14324a; color: #fff; font: inherit; font-weight: 600; }
  .btn-secondary { padding: 11px 18px; border: 1px solid #c8cfd6; border-radius: 9px; background: #fff; color: #1d2329; font: inherit; font-weight: 600; }
</style></head>
<body>
<header><span class="logo">Kestrel Supply</span><nav><span>Cables</span><span>Chargers</span><span>Audio</span><span>Deals</span></nav><span class="cart-link">Cart (1)</span></header>
<div class="crumb">Cables &nbsp;›&nbsp; USB-C &nbsp;›&nbsp; Tern Braided USB-C Cable</div>
<main>
  <div class="hero">
    <svg width="260" height="160" viewBox="0 0 120 70" fill="none">
      <path d="M14 52 C 34 8, 60 8, 60 35 S 88 62, 106 18" stroke="#2f6f5e" stroke-width="7.5" stroke-linecap="round" stroke-dasharray="2 3"/>
      <rect x="2" y="47" width="18" height="12" rx="3" fill="#46515a"/>
      <rect x="100" y="8" width="18" height="12" rx="3" fill="#46515a"/>
    </svg>
  </div>
  <div>
    <span class="badge">In stock · Ships today</span>
    <h1>Tern Braided USB-C Cable (2 m, 100 W)</h1>
    <div class="rating">★★★★★ 4.8 <span>(2,314 verified reviews)</span></div>
    <div class="price-box"><span class="price">$12.99</span><span class="ship">Free shipping</span></div>
    <p style="margin:0;color:#4a5560">Double-braided nylon jacket rated for 25,000 bends with an E-Marker chip for 100 W USB-PD fast charging on laptops, tablets and phones.</p>
    <div class="specs">
      <h3>Specifications</h3>
      <ul>
        <li>Power delivery: up to 100 W (20 V / 5 A)</li>
        <li>Length: 2.0 m · Forest Green braided nylon</li>
        <li>Connectors: Aluminum strain-relief USB-C to USB-C</li>
        <li>Warranty: 2-year replacement guarantee</li>
      </ul>
    </div>
    <div class="actions"><button class="btn-primary">Add to cart</button><button class="btn-secondary">Save for later</button></div>
  </div>
</main></body></html>`;

const machine = (name: string, price: string, tone: string, text: string, specs: string[], svg: string) => `
  <section><div class="photo" style="background: linear-gradient(135deg, ${tone}, #2b211c)">${svg}</div>
  <div><h2>${name} <span class="price">${price}</span></h2><p>${text}</p><ul>${specs.map((s) => `<li>${s}</li>`).join('')}</ul></div></section>`;

const MACHINE_SVG = `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" opacity="0.24">
  <rect x="12" y="10" width="40" height="44" rx="6" stroke="#fff" stroke-width="3"/>
  <path d="M12 24h40" stroke="#fff" stroke-width="3"/>
  <circle cx="24" cy="17" r="2.5" fill="#fff"/>
  <circle cx="33" cy="17" r="2.5" fill="#fff"/>
  <path d="M26 32h12v10a6 6 0 0 1-12 0V32Z" stroke="#fff" stroke-width="2.5"/>
  <path d="M18 48h28" stroke="#fff" stroke-width="3" stroke-linecap="round"/>
</svg>`;

const GUIDE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Espresso machines for beginners – Brewline</title>
<style>
  body { margin: 0; font: 15.5px/1.55 Georgia, 'Times New Roman', serif; color: #2b211c; background: #fbf8f3; }
  header { display: flex; align-items: center; gap: 24px; padding: 15px 48px; border-bottom: 1px solid #eadfd2; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
  .logo { font-weight: 800; font-size: 19px; color: #7a3e1d; }
  nav { display: flex; gap: 18px; font-size: 13px; color: #7b6a5d; }
  article { max-width: 780px; margin: 0 auto; padding: 22px 24px; }
  .kicker { font: 600 11.5px -apple-system, BlinkMacSystemFont, sans-serif; letter-spacing: .08em; text-transform: uppercase; color: #a0522d; }
  h1 { font-size: 31px; line-height: 1.18; margin: 6px 0 6px; }
  .byline { font: 13px -apple-system, BlinkMacSystemFont, sans-serif; color: #7b6a5d; margin-bottom: 14px; }
  section { display: grid; grid-template-columns: 156px 1fr; gap: 20px; margin: 18px 0; }
  .photo { height: 134px; border-radius: 10px; display: grid; place-items: center; }
  h2 { font-size: 20px; margin: 0 0 4px; }
  .price { font: 600 14px -apple-system, BlinkMacSystemFont, sans-serif; color: #a0522d; margin-left: 6px; }
  p { margin: 0 0 6px; }
  ul { margin: 0; padding-left: 18px; font-size: 14px; color: #5a4a3f; }
</style></head>
<body>
<header><span class="logo">Brewline</span><nav><span>Guides</span><span>Reviews</span><span>Beans</span><span>Gear</span></nav></header>
<article>
  <div class="kicker">Buying guide</div>
  <h1>Espresso machines for beginners: three good picks</h1>
  <div class="byline">Updated this month · 9 min read</div>
  <p>Your first espresso machine should be forgiving. These three cover a beginner budget, an all-in-one option, and a machine to grow into.</p>
  ${machine('Breva Mini', '$249', '#c08457', 'A compact single-boiler machine that heats up in 30 seconds. You will need a separate grinder, and its basic steam wand takes practice.', ['No built-in grinder', 'Basic steam wand', 'Pressurized baskets included: easy to get started'], MACHINE_SVG)}
  ${machine('Corso Duo', '$499', '#8c5a3c', 'Grinds, tamps and froths for you, so the first latte comes out right. Fewer knobs to learn, and nothing else to buy.', ['Built-in conical grinder', 'Automatic milk frother', 'Guided dose and tamp'], MACHINE_SVG)}
  ${machine('Lumen Pro', '$899', '#5b3a29', 'A dual-boiler machine with full manual control and a commercial-grade steam wand. Rewarding, but it expects you to dial in every bag.', ['No built-in grinder', 'Commercial steam wand', 'PID temperature and pressure profiling'], MACHINE_SVG)}
</article></body></html>`;

const GUIDE_REPLY = [
  '| | Breva Mini | Corso Duo | Lumen Pro |\n',
  '|---|---|---|---|\n',
  '| Price | $249 | $499 | $899 |\n',
  '| Grinder | – | Built in | – |\n',
  '| Milk | Basic | Automatic | Pro wand |\n',
  '| Ease | Medium | Easy | Hard |\n\n',
  '**For a beginner: the Corso Duo.** It grinds and froths for you, so there is nothing else to buy. ',
  'Under $300? Take the Breva Mini plus a grinder.',
].join('');

const PRICE_COMPARE_REPLY = [
  'Delivered prices for **Tern Braided USB-C Cable (2 m, 100 W)**:\n\n',
  '| Store | Item | Shipping | Delivered |\n',
  '|---|---|---|---|\n',
  '| **Kestrel Supply** | $12.99 | Free | **$12.99** |\n',
  '| Harbor Tech | $11.50 | $3.99 | $15.49 |\n',
  '| Northline Direct | $14.99 | Free | $14.99 |\n\n',
  '**Kestrel Supply is already the lowest delivered price** ($12.99 with free shipping, in stock).',
].join('');

/** Plays the scripted model with natural pacing so viewers can follow every step. */
async function assistant(messages: ChatMessage[]) {
  const { request, history, view } = readTurn(messages);
  const used = (tool: string) => history.includes(`- ${tool} `);

  if (request.includes('braided USB-C cable')) {
    if (history.includes('rejected')) {
      await sleep(250);
      return say('Stopped before paying. The Tern cable is in your cart.');
    }
    if (!used('view_page')) {
      await sleep(320);
      return say('Let me look at the store.', 'view_page');
    }
    if (!used('type')) {
      await sleep(420);
      return say('Searching for braided USB-C cables.', 'type', {
        index: indexOf(view, /\[(\d+)\]<input[^\n]*placeholder="Search products"/),
        text: 'braided usb-c cable',
        submit: true,
      });
    }
    if (!used('extract')) {
      await sleep(550);
      return say('Comparing the results.', 'extract', { query: 'braided cables: price, length and rating' });
    }
    if (!used('click')) {
      await sleep(520);
      return say('The Tern cable is the best rated under $15. Adding it to the cart.', 'click', {
        index: indexOf(view, /\[(\d+)\]<button[^\n]*aria-label="Add Tern Braided USB-C Cable to cart"/),
      });
    }
    await sleep(600);
    return say('Placing the order.', 'click', { index: indexOf(view, /\[(\d+)\]<button[^\n]*>Place order<\/button>/) });
  }

  if (request.includes('<skill name="compare-prices">') || request.includes('Compare prices for this product')) {
    await sleep(420);
    return say(PRICE_COMPARE_REPLY);
  }

  if (!used('read_page')) {
    await sleep(350);
    return say('', 'read_page');
  }
  await sleep(380);
  return say(GUIDE_REPLY);
}

interface CursorState {
  visible: boolean;
  surface: 'site' | 'panel';
  x: number;
  y: number;
  clickAt: number; // timestamp (scene ms) of latest click ripple, or -1
}

interface FrameEntry {
  t: number;
  site: string;
  panel?: string;
  cursor: CursorState;
}

interface Cue {
  t: number;
  name: string;
  box?: { surface: 'site' | 'panel'; x: number; y: number; width: number; height: number };
}

/**
 * Captures synchronized PNG frames from one or two live Chromium windows at ~28-30fps,
 * tracking a smooth virtual cursor and semantic cues for the final video compositor.
 */
class SceneRecorder {
  readonly dir: string;
  readonly framesDir: string;
  private startMs = 0;
  private running = false;
  private loopPromise?: Promise<void>;
  private pendingWrites: Promise<void>[] = [];
  readonly frames: FrameEntry[] = [];
  readonly cues: Cue[] = [];
  cursor: CursorState = { visible: false, surface: 'panel', x: 220, y: 520, clickAt: -1 };

  constructor(
    readonly meta: {
      id: string;
      kind: 'dual' | 'single';
      title: string;
      url: string;
      siteSize: { width: number; height: number };
      panelSize?: { width: number; height: number };
    },
    private site: Page,
    private panel?: Page,
  ) {
    this.dir = path.join(OUT!, meta.id);
    this.framesDir = path.join(this.dir, 'frames');
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.framesDir, { recursive: true });
  }

  now(): number {
    return this.startMs ? Math.round(performance.now() - this.startMs) : 0;
  }

  async start() {
    // Warm up Playwright's native Retina screenshot path (preserves position:fixed overlays and scroll natively).
    await Promise.all([
      this.site.screenshot({ type: 'jpeg', quality: 95, animations: 'allow' }),
      ...(this.panel ? [this.panel.screenshot({ type: 'jpeg', quality: 95, animations: 'allow' })] : []),
    ]);
    this.startMs = performance.now();
    this.running = true;
    this.loopPromise = this.loop();
  }

  private async loop() {
    let idx = 0;
    const targetInterval = 33; // ~30 fps
    while (this.running) {
      const tickStart = performance.now();
      const t = Math.round(tickStart - this.startMs);
      const cursorSnapshot: CursorState = { ...this.cursor };
      try {
        const [siteBuf, panelBuf] = await Promise.all([
          this.site.screenshot({ type: 'jpeg', quality: 95, animations: 'allow' }),
          this.panel ? this.panel.screenshot({ type: 'jpeg', quality: 95, animations: 'allow' }) : Promise.resolve(undefined),
        ]);
        const name = String(idx).padStart(5, '0');
        const siteRel = `frames/s-${name}.jpg`;
        const panelRel = panelBuf ? `frames/p-${name}.jpg` : undefined;
        const w1 = writeFile(path.join(this.dir, siteRel), siteBuf);
        const w2 = panelBuf && panelRel ? writeFile(path.join(this.dir, panelRel), panelBuf) : Promise.resolve();
        const combined = Promise.all([w1, w2]).then(() => {});
        this.pendingWrites.push(combined);
        if (this.pendingWrites.length > 16) {
          await this.pendingWrites.shift();
        }
        this.frames.push({ t, site: siteRel, ...(panelRel ? { panel: panelRel } : {}), cursor: cursorSnapshot });
        idx += 1;
      } catch {
        // Ignore transient teardown errors once stop() is called.
        if (!this.running) break;
      }
      const elapsed = performance.now() - tickStart;
      if (elapsed < targetInterval) await sleep(targetInterval - elapsed);
    }
  }

  mark(name: string, box?: Cue['box']) {
    this.cues.push({ t: this.now(), name, ...(box ? { box } : {}) });
  }

  async moveCursor(surface: 'site' | 'panel', toX: number, toY: number, durationMs = 450) {
    if (!this.cursor.visible || this.cursor.surface !== surface) {
      // Enter smoothly from slightly below-right if appearing fresh.
      this.cursor.visible = true;
      this.cursor.surface = surface;
      if (!this.cursor.x && !this.cursor.y) {
        this.cursor.x = toX + 80;
        this.cursor.y = toY + 70;
      }
    }
    const fromX = this.cursor.x;
    const fromY = this.cursor.y;
    const steps = Math.max(8, Math.round(durationMs / 16));
    for (let i = 1; i <= steps; i++) {
      const p = i / steps;
      const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      this.cursor.x = fromX + (toX - fromX) * ease;
      this.cursor.y = fromY + (toY - fromY) * ease;
      await sleep(durationMs / steps);
    }
  }

  async clickLocator(surface: 'site' | 'panel', locator: Locator, moveMs = 480) {
    const box = await locator.boundingBox();
    if (!box) throw new Error('Target element has no bounding box');
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await this.moveCursor(surface, cx, cy, moveMs);
    await sleep(90);
    this.cursor.clickAt = this.now();
    await locator.click();
    await sleep(140);
    return { surface, ...box };
  }

  async typeSmoothly(locator: Locator, text: string, charMs = 24) {
    await locator.focus();
    for (const ch of text) {
      await locator.pressSequentially(ch, { delay: 0 });
      await sleep(charMs);
    }
  }

  async stop() {
    this.running = false;
    await this.loopPromise;
    await Promise.all(this.pendingWrites);
    const durationMs = Math.round(performance.now() - this.startMs);
    writeFileSync(
      path.join(this.dir, 'meta.json'),
      JSON.stringify({ ...this.meta, durationMs, frames: this.frames, cues: this.cues }, null, 2),
    );
  }
}

/** Opens the extension side panel in its own foreground window so both site and panel paint unthrottled at 30fps. */
async function openPanelWindow(context: BrowserContext, extensionId: string, site: Page): Promise<Page> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const tabId = await tabIdOf(context, site);
  const url = `chrome-extension://${extensionId}/sidepanel.html?tab=${tabId}`;
  const [panel] = await Promise.all([
    context.waitForEvent('page'),
    worker.evaluate(async (targetUrl) => {
      await chrome.windows.create({ url: targetUrl, width: 520, height: 920, type: 'popup' });
    }, url),
  ]);
  await panel.waitForLoadState('domcontentloaded');
  await panel.setViewportSize(PANEL);
  return panel;
}

test.describe.serial('README demo video capture', () => {
  test.skip(!OUT, 'Set DEMO_VIDEO_DIR to capture demo video scenes');
  test.setTimeout(120_000);

  let context: BrowserContext;
  let extensionId: string;
  let server: Awaited<ReturnType<typeof startMockServer>>;

  test.beforeAll(async () => {
    mkdirSync(OUT!, { recursive: true });
    server = await startMockServer({
      assistant,
      streamChunkSize: 10,
      streamDelayMs: 26,
      pages: {
        '/cables': STORE_HTML,
        '/tern-usb-c-cable': PRODUCT_HTML,
        '/espresso-for-beginners': GUIDE_HTML,
      },
      extractAnswer:
        'Braided and under $15: Tern Braided USB-C Cable (2 m, 100 W) $12.99, 4.8 stars from 2,314 reviews; Arc Braided USB-C Cable (1 m, 60 W) $9.99, 4.3 stars from 412 reviews. Strand Pro and the 3 m Strand are braided but cost more than $15.',
    });
    const port = new URL(server.origin).port;
    ({ context, extensionId } = await launch({
      deviceScaleFactor: 2,
      args: [
        `--host-resolver-rules=MAP *.example 127.0.0.1:${port}`,
        '--disable-features=HttpsUpgrades',
        '--window-size=1400,1000',
      ],
    }));
    await seed(
      context,
      extensionId,
      {
        language: 'en',
        connections: [
          {
            id: 'deepseek',
            vendor: 'deepseek',
            name: 'DeepSeek',
            baseURL: `${server.origin}/v1`,
            models: ['deepseek-chat', 'deepseek-reasoner'],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        slots: { chat: { connectionId: 'deepseek', modelId: 'deepseek-chat' } },
        agent: { mode: 'auto', useCdp: true, maxSteps: 20, notifications: false },
      },
      { deepseek: MOCK_KEY },
    );
  });

  test.afterAll(async () => {
    await context?.close();
    await server?.close();
  });

  test('scene 1: ask about the page you are reading', async () => {
    const site = await context.newPage();
    await site.setViewportSize(SITE);
    await site.goto(GUIDE);
    const panel = await openPanelWindow(context, extensionId, site);
    await expect(panel.getByTestId('page-chip')).toContainText('Espresso machines');
    await sleep(350);

    const rec = new SceneRecorder(
      { id: 'chat', kind: 'dual', title: 'Espresso machines for beginners – Brewline', url: 'brewline.example/espresso-for-beginners', siteSize: SITE, panelSize: PANEL },
      site,
      panel,
    );
    rec.cursor = { visible: true, surface: 'panel', x: 320, y: 420, clickAt: -1 };
    await rec.start();

    await sleep(550);
    const input = panel.getByTestId('composer-input');
    await rec.clickLocator('panel', input, 480);
    await rec.typeSmoothly(input, 'Compare the three machines on this page. Which one should a beginner buy?', 22);
    await sleep(180);
    await input.press('Enter');
    await rec.moveCursor('panel', 410, 485, 420);

    await expect(panel.getByTestId('assistant-message').last()).toContainText('plus a grinder', { timeout: 30_000 });
    rec.mark('reply-done');
    // Smoothly scroll the message list to reveal the full recommendation beneath the comparison table.
    await panel.evaluate(() => {
      const scroller = [...document.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 20);
      if (scroller) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    });
    await sleep(2900);

    await rec.stop();
    await panel.close();
    await site.close();
  });

  test('scene 2: acts on sites and pauses before paying', async () => {
    const site = await context.newPage();
    await site.setViewportSize(SITE);
    await site.goto(STORE);
    const panel = await openPanelWindow(context, extensionId, site);
    await expect(panel.getByTestId('page-chip')).toContainText('Kestrel Supply');
    await sleep(350);

    const rec = new SceneRecorder(
      { id: 'agent', kind: 'dual', title: 'USB-C cables – Kestrel Supply', url: 'kestrel-supply.example/cables', siteSize: SITE, panelSize: PANEL },
      site,
      panel,
    );
    rec.cursor = { visible: true, surface: 'panel', x: 310, y: 440, clickAt: -1 };
    await rec.start();

    await sleep(550);
    const input = panel.getByTestId('composer-input');
    await rec.clickLocator('panel', input, 460);
    await rec.typeSmoothly(input, 'Find a braided USB-C cable under $15 with good reviews and order it.', 22);
    await sleep(180);
    await input.press('Enter');
    await rec.moveCursor('panel', 410, 465, 420);

    const card = panel.getByTestId('approval-card');
    await expect(card).toContainText('Place order', { timeout: 30_000 });
    await expect(site.locator('#cart-count')).toHaveText('Cart (1)');
    await sleep(350);

    const cardBox = await card.boundingBox();
    rec.mark('approval-shown', cardBox ? { surface: 'panel', ...cardBox } : undefined);
    await sleep(2600);

    const denyBtn = card.getByRole('button', { name: 'Deny' });
    await rec.clickLocator('panel', denyBtn, 620);
    rec.mark('approval-denied');
    await rec.moveCursor('panel', 410, 485, 420);

    await expect(panel.getByTestId('assistant-message').last()).toContainText('Stopped before paying', { timeout: 15_000 });
    await sleep(2200);

    await rec.stop();
    await panel.close();
    await site.close();
  });

  test('scene 3: built-in slash skills', async () => {
    const site = await context.newPage();
    await site.setViewportSize(SITE);
    await site.goto(PRODUCT);
    const panel = await openPanelWindow(context, extensionId, site);
    await expect(panel.getByTestId('page-chip')).toContainText('Tern Braided');
    await sleep(350);

    const rec = new SceneRecorder(
      { id: 'skills', kind: 'dual', title: 'Tern Braided USB-C Cable – Kestrel Supply', url: 'kestrel-supply.example/tern-usb-c-cable', siteSize: SITE, panelSize: PANEL },
      site,
      panel,
    );
    rec.cursor = { visible: true, surface: 'panel', x: 300, y: 460, clickAt: -1 };
    await rec.start();

    await sleep(450);
    const input = panel.getByTestId('composer-input');
    await rec.clickLocator('panel', input, 440);
    await rec.typeSmoothly(input, '/', 60);
    await expect(panel.getByTestId('composer-menu')).toBeVisible();
    rec.mark('menu-open');
    await sleep(950);

    await input.press('ArrowDown');
    await sleep(280);
    await input.press('ArrowDown');
    await sleep(280);
    await rec.typeSmoothly(input, 'compare', 55);
    await sleep(750);

    // Selecting "Compare prices" fills the ready-to-send prompt and attaches the product page + compare-prices skill.
    await input.press('Enter');
    await sleep(550);
    await input.press('Enter');
    await rec.moveCursor('panel', 410, 485, 380);

    await expect(panel.getByTestId('assistant-message').last()).toContainText('lowest delivered price', { timeout: 20_000 });
    rec.mark('skills-done');
    await sleep(2400);

    await rec.stop();
    await panel.close();
    await site.close();
  });

  test('scene 4: model providers and built-in skills in Settings', async () => {
    const options = await context.newPage();
    await options.setViewportSize(SETTINGS);
    await options.goto(`chrome-extension://${extensionId}/options.html#providers`);
    const models = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
    await patchSettings(options, (settings) => ({
      ...settings,
      connections: [
        { id: 'openai', vendor: 'openai', name: 'OpenAI', baseURL: 'https://api.openai.com/v1', models: models('gpt', 14), createdAt: 1, updatedAt: 1 },
        { id: 'anthropic', vendor: 'anthropic', name: 'Claude', baseURL: 'https://api.anthropic.com/v1', models: models('claude', 6), createdAt: 2, updatedAt: 2 },
        { id: 'google', vendor: 'google', name: 'Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta', models: models('gemini', 9), createdAt: 3, updatedAt: 3 },
        { id: 'deepseek', vendor: 'deepseek', name: 'DeepSeek', baseURL: 'https://api.deepseek.com', models: ['deepseek-chat', 'deepseek-reasoner'], createdAt: 4, updatedAt: 4 },
        { id: 'ollama', vendor: 'openai-compatible', presetId: 'ollama', name: 'Local models', baseURL: 'http://localhost:11434/v1', models: models('local', 3), createdAt: 5, updatedAt: 5 },
      ],
    }));
    await options.reload();
    await expect(options.getByText('Local models')).toBeVisible();
    await sleep(450);

    const rec = new SceneRecorder(
      {
        id: 'settings',
        kind: 'single',
        title: 'Browser Helper Lite – Settings',
        url: 'Browser Helper Lite  ·  chrome-extension://…/options.html',
        siteSize: SETTINGS,
      },
      options,
    );
    rec.cursor = { visible: true, surface: 'site', x: 640, y: 360, clickAt: -1 };
    await rec.start();

    await sleep(2500);
    const skillsNav = options.locator('nav a[href="#skills"]');
    await rec.clickLocator('site', skillsNav, 620);
    await expect(options.getByTestId('builtin-skills')).toBeVisible();
    rec.mark('settings-skills');
    await rec.moveCursor('site', 660, 380, 480);
    await sleep(750);

    // Smoothly scroll down the 18 built-in skills list.
    const scrollSteps = 60;
    const scrollDist = 320;
    const scrollDur = 2000;
    for (let i = 1; i <= scrollSteps; i++) {
      const p = i / scrollSteps;
      const ease = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
      const y = Math.round(scrollDist * ease);
      await options.evaluate((top) => window.scrollTo(0, top), y);
      await sleep(scrollDur / scrollSteps);
    }
    await sleep(1400);

    await rec.stop();
    await options.close();
  });
});
