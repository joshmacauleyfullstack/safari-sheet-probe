import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const UDID = process.env.UDID;
const OUT = path.resolve(process.env.OUT || 'out');
const APPIUM = process.env.APPIUM_URL || 'http://127.0.0.1:4723';
const SAFARI = 'com.apple.mobilesafari';
const SETTINGS = 'com.apple.Preferences';
const LAYOUTS = (process.env.LAYOUTS || 'Bottom,Compact').split(',').map((s) => s.trim()).filter(Boolean);
const WANT = (process.env.PAGES || '').split(',').map((s) => s.trim()).filter(Boolean);
const PAGES = JSON.parse(fs.readFileSync(process.env.PAGES_FILE || 'pages.json', 'utf8')).filter((p) => !WANT.length || WANT.includes(p.id));
const SPEED = Number(process.env.SPEED || 1);
const LOAD_TIMEOUT_MS = Number(process.env.LOAD_TIMEOUT_MS || 90000);
const PASS_TIMEOUT_MS = Number(process.env.PASS_TIMEOUT_MS || 360000);
const MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const DATE_PRED = `type == 'XCUIElementTypeStaticText' AND label MATCHES '.*([0-9]{2} (${MONTHS})|(${MONTHS}) [0-9]{2}).*'`;
const APPLY_PRED = `type == 'XCUIElementTypeButton' AND label == 'Apply'`;
const ACCEPT_PRED = `type == 'XCUIElementTypeButton' AND label == 'Accept'`;
const TIP_PRED = `type == 'XCUIElementTypeButton' AND (name == 'xmark.circle.fill' OR label IN {'Close', 'Not Now', 'Continue'})`;
const BAR_PRED = `name == 'TabBarItemTitle' OR name BEGINSWITH 'CapsuleNavigationBar' OR type == 'XCUIElementTypeToolbar'`;

fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / SPEED));
const logLines = [];
function note(...a) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  logLines.push(line);
}

// Bumped when a pass times out, so the abandoned pass stops at its next Appium call.
let GEN = 0;
class Cancelled extends Error {}

async function http(method, p, body, timeoutMs = 90000, gen = null) {
  if (gen !== null && gen !== GEN) throw new Cancelled('pass cancelled');
  const res = await fetch(APPIUM + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${String(j?.value?.message || JSON.stringify(j)).slice(0, 400)}`);
  return j.value;
}

let SID;
let SCREEN;
const elId = (e) => e['element-6066-11e4-a52e-4f735466cecf'] || e.ELEMENT;

// One driver per pass (or the setup phase), bound to a generation.
function driver(gen) {
  const s = (p) => `/session/${SID}${p}`;
  const call = (method, p, body, timeoutMs) => http(method, s(p), body, timeoutMs, gen);
  const d = {
    alive() {
      if (gen !== null && gen !== GEN) throw new Cancelled('pass cancelled');
    },
    exec: (script, args = {}) => call('POST', '/execute/sync', { script, args: [args] }),
    rect: (id) => call('GET', `/element/${id}/rect`),
    attr: (id, n) => call('GET', `/element/${id}/attribute/${n}`).catch((e) => {
      if (e instanceof Cancelled) throw e;
      return null;
    }),
    click: (id) => call('POST', `/element/${id}/click`, {}),
    async find(pred) {
      try {
        return (await call('POST', '/elements', { using: '-ios predicate string', value: pred })).map(elId);
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        note('find error', e.message);
        return [];
      }
    },
    async hittable(id) {
      return String(await d.attr(id, 'hittable')) === 'true';
    },
    async describe(id) {
      const [r, hittable, visible, label, name] = await Promise.all([d.rect(id), d.attr(id, 'hittable'), d.attr(id, 'visible'), d.attr(id, 'label'), d.attr(id, 'name')]);
      return { rect: r, hittable: String(hittable) === 'true', visible: String(visible) === 'true', label, name };
    },
    async describeAll(pred, max = 6) {
      const out = [];
      for (const id of (await d.find(pred)).slice(0, max)) out.push(await d.describe(id).catch((e) => ({ error: e.message })));
      return out;
    },
    async firstHittable(pred) {
      for (const id of await d.find(pred)) if (await d.hittable(id)) return id;
      return null;
    },
    async tap(x, y) {
      await call('POST', '/actions', {
        actions: [{
          type: 'pointer', id: 'finger', parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 90 },
            { type: 'pointerUp', button: 0 },
          ],
        }],
      });
      await call('DELETE', '/actions').catch(() => {});
    },
    async drag(fromY, toY) {
      await d.exec('mobile: dragFromToForDuration', { fromX: SCREEN.width / 2, fromY, toX: SCREEN.width / 2, toY, duration: 0.4 });
      await sleep(700);
    },
    async source(name) {
      try {
        fs.writeFileSync(path.join(OUT, `${name}.xml`), await call('GET', '/source', undefined, 60000));
        return `${name}.xml`;
      } catch (e) {
        if (e instanceof Cancelled) throw e;
        note('source failed', e.message);
        return null;
      }
    },
    async dismissTips(tag) {
      let n = 0;
      for (const id of await d.find(TIP_PRED)) {
        if (!(await d.hittable(id))) continue;
        note(`dismiss tip "${await d.attr(id, 'label')}" (${tag})`);
        await d.click(id).catch(() => {});
        n++;
        await sleep(1000);
      }
      return n;
    },
  };
  return d;
}

const sim = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
function shot(name) {
  const f = path.join(OUT, `${name}.png`);
  try {
    sim('io', UDID, 'screenshot', '--type=png', f);
    return path.basename(f);
  } catch (e) {
    note('screenshot failed', name, e.message);
    return null;
  }
}
function record(name) {
  const f = path.join(OUT, `${name}.mp4`);
  const p = spawn('xcrun', ['simctl', 'io', UDID, 'recordVideo', '--codec=h264', '--force', f], { stdio: 'ignore' });
  return async () => {
    p.kill('SIGINT');
    await Promise.race([new Promise((r) => p.on('exit', r)), sleep(15000 * SPEED)]);
    return fs.existsSync(f) ? path.basename(f) : null;
  };
}
function safariDefaults(name) {
  let txt = '';
  try {
    txt = sim('spawn', UDID, 'defaults', 'read', SAFARI);
  } catch (e) {
    txt = `ERROR: ${e.stderr || e.message}`;
  }
  fs.writeFileSync(path.join(OUT, `${name}.txt`), txt);
  return txt;
}

async function scrollFind(d, pred, label, max = 18) {
  for (let i = 0; i < max; i++) {
    const id = await d.firstHittable(pred);
    if (id) return id;
    await d.drag(SCREEN.height * 0.75, SCREEN.height * 0.35);
  }
  shot(`settings-missing-${label}`);
  await d.source(`settings-missing-${label}`);
  throw new Error(`Settings: could not find ${label}`);
}

const ROW = (label) => `label == '${label}' AND (type == 'XCUIElementTypeCell' OR type == 'XCUIElementTypeButton' OR type == 'XCUIElementTypeStaticText')`;

const layoutResults = [];
async function setLayout(d, layout) {
  const key = layout.toLowerCase();
  const before = safariDefaults(`defaults-before-${key}`);
  await d.exec('mobile: terminateApp', { bundleId: SETTINGS }).catch(() => {});
  await d.exec('mobile: activateApp', { bundleId: SETTINGS });
  await sleep(2500);
  // Settings can reopen on the last pane: start from whichever pane is showing.
  const optionPred = `label == '${layout}' OR name == '${layout}'`;
  const onSafariPane = (await d.find(`label == 'Compact' OR name == 'Compact'`)).length > 0;
  if (!onSafariPane) {
    const safariRow = await d.firstHittable(ROW('Safari'));
    if (safariRow) {
      await d.click(safariRow);
    } else {
      await d.click(await scrollFind(d, ROW('Apps'), 'apps'));
      await sleep(1500);
      await d.click(await scrollFind(d, ROW('Safari'), 'safari'));
    }
    await sleep(1500);
  }
  const opt = await scrollFind(d, optionPred, `layout-${key}`);
  await d.click(opt);
  await sleep(1200);
  const pic = shot(`settings-${key}`);
  await d.source(`settings-${key}`);
  const after = safariDefaults(`defaults-after-${key}`);
  const beforeLines = new Set(before.split('\n'));
  const changed = after.split('\n').filter((l) => !beforeLines.has(l));
  note(`layout ${layout} set; Safari defaults lines changed:`, changed);
  layoutResults.push({ layout, screenshot: pic, defaultsChanged: changed, option: await d.describe(opt).catch(() => null) });
  await d.exec('mobile: terminateApp', { bundleId: SETTINGS }).catch(() => {});
}

async function jsMetrics() {
  try {
    const ctxs = await http('GET', `/session/${SID}/contexts`, undefined, 30000);
    const names = ctxs.map((c) => (typeof c === 'string' ? c : c.id));
    const web = names.filter((n) => n.startsWith('WEBVIEW')).pop();
    if (!web) return { contexts: names, error: 'no webview context' };
    await http('POST', `/session/${SID}/context`, { name: web }, 30000);
    const v = await http('POST', `/session/${SID}/execute/sync`, {
      script: `var probe=function(u){var x=document.createElement('div');x.style.cssText='position:absolute;top:0;left:-9px;width:1px;height:100'+u;document.body.appendChild(x);var h=x.offsetHeight;x.remove();return h;};
var f=document.querySelector('iframe');var r=f?f.getBoundingClientRect():null;
return {url:location.href,innerHeight:innerHeight,innerWidth:innerWidth,visualViewport:window.visualViewport?{h:visualViewport.height,w:visualViewport.width,top:visualViewport.offsetTop}:null,
clientHeight:document.documentElement.clientHeight,htmlHeight:document.documentElement.getBoundingClientRect().height,vh:probe('vh'),dvh:probe('dvh'),svh:probe('svh'),lvh:probe('lvh'),
iframe:r?{top:r.top,bottom:r.bottom,height:r.height,src:f.src}:null,screen:{h:screen.height,w:screen.width},dpr:devicePixelRatio,ua:navigator.userAgent};`,
      args: [],
    }, 30000);
    return { context: web, ...v };
  } catch (e) {
    return { error: e.message };
  } finally {
    await http('POST', `/session/${SID}/context`, { name: 'NATIVE_APP' }, 30000).catch(() => {});
  }
}

const bottomOf = (r) => (r ? r.y + r.height : null);

// Top of Safari's bottom bar: the highest bar element in the lower half of the screen.
// `visible` is ignored on purpose: a tip popover over the bar makes it false.
function barTop(bars) {
  const tops = bars.filter((b) => b.rect && b.rect.y > SCREEN.height / 2).map((b) => b.rect.y);
  return tops.length ? Math.min(...tops) : null;
}

async function waitForDateField(d, id) {
  const start = Date.now();
  let nextShot = 15000;
  const timeline = [];
  for (;;) {
    d.alive();
    await d.dismissTips(id);
    const date = await d.firstHittable(DATE_PRED);
    if (date) return { date, timeline, waitedMs: Date.now() - start };
    const elapsed = (Date.now() - start) * SPEED;
    if (elapsed >= nextShot) {
      timeline.push(shot(`${id}-wait-${Math.round(nextShot / 1000)}s`));
      nextShot += 15000;
    }
    if (elapsed >= LOAD_TIMEOUT_MS) return { date: null, timeline, waitedMs: Date.now() - start };
    await sleep(1500);
  }
}

async function pass(gen, id, page, label) {
  const d = driver(gen);
  const r = { pass: label };
  sim('openurl', UDID, page.url);
  await sleep(3000);
  const w = await waitForDateField(d, id);
  r.waitTimeline = w.timeline;
  r.waitedMs = w.waitedMs;
  await sleep(2500);
  await d.dismissTips(id);
  r.loadedShot = shot(`${id}-1-loaded`);
  r.barsLoaded = await d.describeAll(BAR_PRED);
  r.frame = page.frameLabel ? (await d.describeAll(`label == '${page.frameLabel}'`, 2))[0] || null : null;
  const accept = (await d.find(ACCEPT_PRED))[0];
  r.cookieBanner = accept ? await d.describe(accept) : null;
  if (!w.date) {
    await d.source(`${id}-1-loaded`);
    throw new Error(`date field not found after ${Math.round(LOAD_TIMEOUT_MS / 1000)}s (white label not rendered?)`);
  }
  note(`${id} date field found after ${Math.round(w.waitedMs / 1000)}s`);
  r.dateField = await d.describe(w.date);
  await d.click(w.date);
  await sleep(2500);
  r.openShot = shot(`${id}-2-picker-open`);
  await d.source(`${id}-2-picker-open`);
  r.barsOpen = await d.describeAll(BAR_PRED);
  const applyIds = await d.find(APPLY_PRED);
  r.apply = applyIds.length ? await d.describe(applyIds[applyIds.length - 1]) : null;
  r.screenHeight = SCREEN.height;
  r.toolbarTop = barTop(r.barsOpen);
  r.frameBottom = bottomOf(r.frame?.rect);
  r.frameBelowToolbarTop = r.toolbarTop !== null && r.frameBottom !== null ? Math.round(r.frameBottom - r.toolbarTop) : null;
  if (r.apply) {
    const a = r.apply.rect;
    r.applyBottom = bottomOf(a);
    r.applyBelowToolbarTop = r.toolbarTop !== null ? Math.round(r.applyBottom - r.toolbarTop) : null;
    const cx = a.x + a.width / 2;
    const cy = a.y + a.height / 2;
    if (cy < SCREEN.height) {
      await d.tap(cx, cy);
      await sleep(2000);
      const still = await d.find(APPLY_PRED);
      r.applyTapClosedPicker = !(still.length && String(await d.attr(still[still.length - 1], 'visible')) === 'true');
    } else {
      r.applyTapClosedPicker = false;
      r.applyTapSkipped = 'Apply centre is below the bottom of the screen';
    }
    r.afterShot = shot(`${id}-3-after-apply-tap`);
  }
  d.alive();
  r.js = await jsMetrics();
  return r;
}

async function scenario(layout, page) {
  const id = `${layout.toLowerCase()}-${page.id}`;
  const res = { id, layout, page: page.id, label: page.label, url: page.url, passes: [] };
  note(`=== ${id}`);
  for (const [n, label] of [[1, 'fresh (cookie banner untouched)'], [2, 'cookies accepted, reloaded']]) {
    const gen = ++GEN;
    const d = driver(gen);
    await d.exec('mobile: terminateApp', { bundleId: SAFARI }).catch(() => {});
    const stop = record(`${id}-p${n}`);
    let r;
    let timer;
    try {
      r = await Promise.race([
        pass(gen, `${id}-p${n}`, page, label),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`pass timed out after ${PASS_TIMEOUT_MS / 1000}s`)), PASS_TIMEOUT_MS / SPEED); }),
      ]);
    } catch (e) {
      GEN++;
      note(`${id} pass ${n} error`, e.message);
      r = { pass: label, error: e.message, errorShot: shot(`${id}-p${n}-error`) };
      await driver(null).source(`${id}-p${n}-error`);
    } finally {
      clearTimeout(timer);
    }
    r.video = await stop();
    res.passes.push(r);
    note(`${id} pass ${n}:`, verdict(r)[0], verdict(r)[1]);
    if (n === 1) {
      const nd = driver(null);
      const accept = await nd.firstHittable(ACCEPT_PRED);
      if (!accept) {
        note(`${id}: no cookie banner, skipping pass 2`);
        break;
      }
      await nd.click(accept).catch(() => {});
      await sleep(1000);
    }
  }
  return res;
}

function verdict(p) {
  if (p.error) return ['error', p.error];
  if (!p.apply) return ['error', 'picker opened but no Apply button was found in the accessibility tree'];
  if (p.applyTapClosedPicker) {
    return ['ok', `Apply visible and tapping it closed the picker (Apply bottom ${Math.round(p.applyBottom)}pt, bar top ${p.toolbarTop ?? 'n/a'}pt)`];
  }
  return ['bug', `Apply not usable: Apply bottom ${Math.round(p.applyBottom)}pt, bar top ${p.toolbarTop ?? 'n/a'}pt, screen ${p.screenHeight}pt${p.applyTapSkipped ? `; ${p.applyTapSkipped}` : ''}`];
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function report(meta, results) {
  const img = (f, cap) => (f ? `<figure><a href="${esc(f)}"><img src="${esc(f)}" loading="lazy" alt="${esc(cap)}"></a><figcaption>${esc(cap)}</figcaption></figure>` : '');
  const rows = results.map((res) => res.passes.map((p) => {
    const [cls, why] = verdict(p);
    const timeline = (p.waitTimeline || []).map((f, i) => img(f, `Waiting ${(i + 1) * 15}s`)).join('');
    return `<section class="${cls}"><h2>${esc(res.layout)} &middot; ${esc(res.label)} <small>${esc(p.pass)}</small></h2>
<p class="v">${cls.toUpperCase()}: ${esc(why)}</p>
<p class="m">Frame bottom ${esc(p.frameBottom ?? 'n/a')}pt &middot; bar top ${esc(p.toolbarTop ?? 'n/a')}pt &middot; Apply bottom ${esc(p.applyBottom ? Math.round(p.applyBottom) : 'n/a')}pt &middot; screen ${esc(p.screenHeight ?? 'n/a')}pt</p>
<div class="shots">${timeline}${img(p.loadedShot, 'Loaded')}${img(p.openShot, 'Date picker open')}${img(p.afterShot, 'After tapping Apply')}${img(p.errorShot, 'Error state')}</div>
${p.video ? `<video controls preload="none" src="${esc(p.video)}"></video>` : ''}
<details><summary>Measurements</summary><pre>${esc(JSON.stringify(p, null, 2))}</pre></details></section>`;
  }).join('')).join('');
  const layouts = layoutResults.map((l) => `<figure>${l.screenshot ? `<img src="${esc(l.screenshot)}" alt="Settings">` : ''}<figcaption>Settings: ${esc(l.layout)}<br><code>${esc((l.defaultsChanged || []).join(' | '))}</code></figcaption></figure>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Safari Sheet Probe</title>
<style>:root{--bg:#fff;--fg:#111;--mut:#666;--ok:#1b7f3b;--bug:#c62828;--err:#a15c00;--line:#ddd}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#121212;--fg:#eee;--mut:#aaa;--line:#333}}
body{background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;margin:0 auto;max-width:1200px;padding:16px}
section{border:1px solid var(--line);border-left:6px solid var(--line);border-radius:8px;padding:12px 16px;margin:16px 0}
section.ok{border-left-color:var(--ok)}section.bug{border-left-color:var(--bug)}section.error{border-left-color:var(--err)}
.v{font-weight:600}.ok .v{color:var(--ok)}.bug .v{color:var(--bug)}.error .v{color:var(--err)}.m{color:var(--mut);font-size:13px}
.shots{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:200px}figure img{width:100%;border:1px solid var(--line);border-radius:6px}
figcaption{font-size:12px;color:var(--mut)}video{max-width:320px;margin-top:8px}pre{overflow:auto;font-size:12px}small{color:var(--mut);font-weight:400}
code{word-break:break-all}</style></head><body>
<h1>iOS Safari date picker probe</h1>
<p>${esc(meta.device)} &middot; ${esc(meta.runtime)} &middot; ${esc(meta.xcode)} &middot; run ${esc(meta.run)} &middot; ${esc(meta.when)}</p>
<h2>Tab layout settings</h2><div class="shots">${layouts}</div>
${rows}</body></html>`;
}

function writeOutputs(meta, results) {
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ meta, layoutResults, results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'index.html'), report(meta, results));
  fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n'));
}

async function main() {
  const meta = {
    device: process.env.DEVICE,
    runtime: process.env.RUNTIME,
    xcode: (() => {
      try {
        return execFileSync('xcodebuild', ['-version'], { encoding: 'utf8' }).split('\n')[0];
      } catch {
        return 'unknown';
      }
    })(),
    run: process.env.GITHUB_RUN_ID || 'local',
    when: new Date().toISOString(),
  };
  const caps = {
    platformName: 'iOS',
    'appium:automationName': 'XCUITest',
    'appium:udid': UDID,
    'appium:bundleId': SETTINGS,
    'appium:noReset': true,
    'appium:newCommandTimeout': 900,
    'appium:wdaLaunchTimeout': 240000,
    'appium:wdaConnectionTimeout': 240000,
    'appium:includeSafariInWebviews': true,
    'appium:webviewConnectTimeout': 15000,
    'appium:shouldTerminateApp': false,
  };
  for (let i = 1; i <= 2 && !SID; i++) {
    try {
      note(`creating session (attempt ${i})`);
      SID = (await http('POST', '/session', { capabilities: { alwaysMatch: caps } }, 420000)).sessionId;
    } catch (e) {
      note(`session attempt ${i} failed`, e.message);
      await sleep(5000);
    }
  }
  if (!SID) throw new Error('no Appium session');
  SCREEN = await http('GET', `/session/${SID}/window/rect`);
  note('session', SID, 'screen', SCREEN);

  const results = [];
  for (const layout of LAYOUTS) {
    try {
      await setLayout(driver(null), layout);
    } catch (e) {
      note(`could not set layout ${layout}`, e.message);
      layoutResults.push({ layout, screenshot: shot(`settings-${layout.toLowerCase()}-failed`), defaultsChanged: [`FAILED: ${e.message}`] });
      continue;
    }
    for (const page of PAGES) {
      results.push(await scenario(layout, page));
      writeOutputs(meta, results);
    }
  }
  writeOutputs(meta, results);
  await http('DELETE', `/session/${SID}`).catch(() => {});
  const counts = results.flatMap((r) => r.passes).reduce((m, p) => ({ ...m, [verdict(p)[0]]: (m[verdict(p)[0]] || 0) + 1 }), {});
  note('SUMMARY', counts);
}

main()
  .catch((e) => {
    note('FATAL', e.stack || e.message);
    process.exitCode = 1;
  })
  .finally(() => fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n')));
