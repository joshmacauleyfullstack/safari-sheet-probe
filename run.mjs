import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const UDID = process.env.UDID;
const OUT = path.resolve(process.env.OUT || 'out');
const APPIUM = 'http://127.0.0.1:4723';
const SAFARI = 'com.apple.mobilesafari';
const SETTINGS = 'com.apple.Preferences';
const LAYOUTS = (process.env.LAYOUTS || 'Bottom,Compact').split(',').map((s) => s.trim()).filter(Boolean);
const WANT = (process.env.PAGES || '').split(',').map((s) => s.trim()).filter(Boolean);
const PAGES = JSON.parse(fs.readFileSync('pages.json', 'utf8')).filter((p) => !WANT.length || WANT.includes(p.id));
const MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';
const DATE_PRED = `type == 'XCUIElementTypeStaticText' AND label MATCHES '.*([0-9]{2} (${MONTHS})|(${MONTHS}) [0-9]{2}).*'`;
const APPLY_PRED = `label == 'Apply' AND type == 'XCUIElementTypeButton'`;

fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = [];
function note(...a) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
  console.log(line);
  logLines.push(line);
}

async function http(method, p, body, timeoutMs = 90000) {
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
const s = (p) => `/session/${SID}${p}`;
const exec = (script, args = {}) => http('POST', s('/execute/sync'), { script, args: [args] });
const elId = (e) => e['element-6066-11e4-a52e-4f735466cecf'] || e.ELEMENT;
const rect = (id) => http('GET', s(`/element/${id}/rect`));
const attr = (id, n) => http('GET', s(`/element/${id}/attribute/${n}`)).catch(() => null);
const click = (id) => http('POST', s(`/element/${id}/click`), {});

async function find(pred, timeoutMs = 0) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const v = await http('POST', s('/elements'), { using: '-ios predicate string', value: pred });
      if (v.length) return v.map(elId);
    } catch (e) {
      note('find error', e.message);
    }
    if (Date.now() >= end) return [];
    await sleep(700);
  }
}

async function describe(id) {
  const [r, hittable, visible, label] = await Promise.all([rect(id), attr(id, 'hittable'), attr(id, 'visible'), attr(id, 'label')]);
  return { rect: r, hittable: String(hittable) === 'true', visible: String(visible) === 'true', label };
}

async function tap(x, y) {
  await http('POST', s('/actions'), {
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
  await http('DELETE', s('/actions')).catch(() => {});
}

const sim = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
function shot(name) {
  const f = path.join(OUT, `${name}.png`);
  sim('io', UDID, 'screenshot', '--type=png', f);
  return path.basename(f);
}
async function source(name) {
  try {
    fs.writeFileSync(path.join(OUT, `${name}.xml`), await http('GET', s('/source'), undefined, 60000));
    return `${name}.xml`;
  } catch (e) {
    note('source failed', e.message);
    return null;
  }
}
function record(name) {
  const f = path.join(OUT, `${name}.mp4`);
  const p = spawn('xcrun', ['simctl', 'io', UDID, 'recordVideo', '--codec=h264', '--force', f], { stdio: 'ignore' });
  return async () => {
    p.kill('SIGINT');
    await Promise.race([new Promise((r) => p.on('exit', r)), sleep(15000)]);
    return fs.existsSync(f) ? path.basename(f) : null;
  };
}
function safariDefaults(name) {
  try {
    const txt = sim('spawn', UDID, 'defaults', 'read', SAFARI);
    fs.writeFileSync(path.join(OUT, `${name}.txt`), txt);
    return txt;
  } catch (e) {
    fs.writeFileSync(path.join(OUT, `${name}.txt`), String(e.stderr || e.message));
    return '';
  }
}

let SCREEN;
async function drag(fromY, toY) {
  await exec('mobile: dragFromToForDuration', { fromX: SCREEN.width / 2, fromY, toX: SCREEN.width / 2, toY, duration: 0.4 });
  await sleep(700);
}
async function scrollFind(pred, label, max = 18) {
  for (let i = 0; i < max; i++) {
    for (const id of await find(pred)) {
      if ((await attr(id, 'hittable')) === true || String(await attr(id, 'hittable')) === 'true') return id;
    }
    await drag(SCREEN.height * 0.75, SCREEN.height * 0.35);
  }
  shot(`settings-missing-${label}`);
  await source(`settings-missing-${label}`);
  throw new Error(`Settings: could not find ${label}`);
}

async function dismissSheets(tag) {
  for (const lbl of ['Continue', 'Not Now', 'Close', 'Done', 'OK', 'Allow']) {
    for (const id of await find(`type == 'XCUIElementTypeButton' AND label == '${lbl}'`)) {
      if (String(await attr(id, 'hittable')) !== 'true') continue;
      note(`dismiss "${lbl}" (${tag})`);
      await click(id).catch(() => {});
      await sleep(1200);
    }
  }
}

const layoutResults = [];
async function setLayout(layout) {
  const before = safariDefaults(`defaults-before-${layout.toLowerCase()}`);
  await exec('mobile: terminateApp', { bundleId: SETTINGS }).catch(() => {});
  await exec('mobile: activateApp', { bundleId: SETTINGS });
  await sleep(2500);
  await click(await scrollFind(`label == 'Apps' AND (type == 'XCUIElementTypeCell' OR type == 'XCUIElementTypeButton' OR type == 'XCUIElementTypeStaticText')`, 'apps'));
  await sleep(1500);
  await click(await scrollFind(`label == 'Safari' AND (type == 'XCUIElementTypeCell' OR type == 'XCUIElementTypeButton' OR type == 'XCUIElementTypeStaticText')`, 'safari'));
  await sleep(1500);
  const opt = await scrollFind(`label == '${layout}' OR name == '${layout}'`, `layout-${layout}`);
  await click(opt);
  await sleep(1200);
  const pic = shot(`settings-${layout.toLowerCase()}`);
  await source(`settings-${layout.toLowerCase()}`);
  const after = safariDefaults(`defaults-after-${layout.toLowerCase()}`);
  const changed = after.split('\n').filter((l) => !before.split('\n').includes(l));
  note(`layout ${layout} set; Safari defaults lines changed:`, changed);
  layoutResults.push({ layout, screenshot: pic, defaultsChanged: changed, selected: await describe(opt).catch(() => null) });
  await exec('mobile: terminateApp', { bundleId: SETTINGS }).catch(() => {});
}

async function safariChrome() {
  const out = {};
  for (const [key, pred] of Object.entries({
    webview: `type == 'XCUIElementTypeWebView'`,
    toolbar: `type == 'XCUIElementTypeToolbar'`,
    address: `name == 'TabBarItemTitle' OR label == 'Address' OR name == 'URL'`,
  })) {
    out[key] = [];
    for (const id of (await find(pred)).slice(0, 4)) out[key].push(await describe(id).catch((e) => ({ error: e.message })));
  }
  return out;
}

async function jsMetrics() {
  try {
    const ctxs = await http('GET', s('/contexts'));
    const names = ctxs.map((c) => (typeof c === 'string' ? c : c.id));
    const web = names.filter((n) => n.startsWith('WEBVIEW')).pop();
    if (!web) return { contexts: names, error: 'no webview context' };
    await http('POST', s('/context'), { name: web });
    const v = await http('POST', s('/execute/sync'), {
      script: `var probe=function(u){var d=document.createElement('div');d.style.cssText='position:absolute;top:0;left:-9px;width:1px;height:100'+u;document.body.appendChild(d);var h=d.offsetHeight;d.remove();return h;};
var f=document.querySelector('iframe');var r=f?f.getBoundingClientRect():null;
return {url:location.href,innerHeight:innerHeight,innerWidth:innerWidth,visualViewport:window.visualViewport?{h:visualViewport.height,w:visualViewport.width,top:visualViewport.offsetTop}:null,
clientHeight:document.documentElement.clientHeight,htmlHeight:document.documentElement.getBoundingClientRect().height,vh:probe('vh'),dvh:probe('dvh'),svh:probe('svh'),lvh:probe('lvh'),
iframe:r?{top:r.top,bottom:r.bottom,height:r.height,src:f.src}:null,screen:{h:screen.height,w:screen.width},dpr:devicePixelRatio,ua:navigator.userAgent};`,
      args: [],
    });
    return { context: web, ...v };
  } catch (e) {
    return { error: e.message };
  } finally {
    await http('POST', s('/context'), { name: 'NATIVE_APP' }).catch(() => {});
  }
}

async function firstHittable(pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const id of await find(pred)) if (String(await attr(id, 'hittable')) === 'true') return id;
    await sleep(800);
  }
  return null;
}

async function pass(id, page, label) {
  const r = { pass: label };
  sim('openurl', UDID, page.url);
  await sleep(4000);
  await dismissSheets(id);
  const date = await firstHittable(DATE_PRED, 45000);
  await sleep(3000);
  r.loadedShot = shot(`${id}-1-loaded`);
  note(`${id} loaded; date field ${date ? 'found' : 'missing'}`);
  r.chromeLoaded = await safariChrome();
  const cookieAccept = (await find(`type == 'XCUIElementTypeButton' AND label == 'Accept'`))[0];
  r.cookieBanner = cookieAccept ? await describe(cookieAccept) : null;
  if (!date) throw new Error('date field not found');
  r.dateField = await describe(date);
  await click(date);
  note(`${id} tapped date field`);
  await sleep(2500);
  r.openShot = shot(`${id}-2-picker-open`);
  await source(`${id}-2-picker-open`);
  r.chromeOpen = await safariChrome();
  const applies = await find(APPLY_PRED, 6000);
  r.apply = applies.length ? await describe(applies[applies.length - 1]) : null;
  const wv = (r.chromeOpen.webview.find((w) => w.visible) || r.chromeOpen.webview[0] || {}).rect;
  if (r.apply) {
    const a = r.apply.rect;
    r.applyBottom = a.y + a.height;
    r.screenHeight = SCREEN.height;
    r.webviewBottom = wv ? wv.y + wv.height : null;
    const toolbarTops = [...r.chromeOpen.toolbar, ...r.chromeOpen.address].filter((t) => t.rect && t.visible).map((t) => t.rect.y).filter((y) => y > SCREEN.height / 2);
    r.toolbarTop = toolbarTops.length ? Math.min(...toolbarTops) : null;
    r.applyBelowToolbarTop = r.toolbarTop !== null ? Math.round(r.applyBottom - r.toolbarTop) : null;
    const cx = a.x + a.width / 2;
    const cy = a.y + a.height / 2;
    if (cy < SCREEN.height) {
      await tap(cx, cy);
      await sleep(2000);
      const still = await find(APPLY_PRED);
      r.applyTapClosedDrawer = !(still.length && String(await attr(still[still.length - 1], 'visible')) === 'true');
    } else {
      r.applyTapClosedDrawer = false;
      r.applyTapSkipped = 'Apply centre is below the screen';
    }
    r.afterShot = shot(`${id}-3-after-apply-tap`);
  }
  r.js = await jsMetrics();
  return { r, cookieAccept };
}

async function scenario(layout, page) {
  const id = `${layout.toLowerCase()}-${page.id}`;
  const res = { id, layout, page: page.id, label: page.label, url: page.url, passes: [] };
  note(`=== ${id}`);
  for (const [n, label] of [[1, 'fresh (cookie banner untouched)'], [2, 'cookies accepted, reloaded']]) {
    await exec('mobile: terminateApp', { bundleId: SAFARI }).catch(() => {});
    const stop = record(`${id}-p${n}`);
    let out;
    try {
      out = await Promise.race([
        pass(`${id}-p${n}`, page, label),
        sleep(360000).then(() => { throw new Error('scenario pass timed out after 6 min'); }),
      ]);
      res.passes.push(out.r);
    } catch (e) {
      note(`${id} pass ${n} error`, e.message);
      res.passes.push({ pass: label, error: e.message, errorShot: shot(`${id}-p${n}-error`) });
      await source(`${id}-p${n}-error`);
    }
    res.passes[res.passes.length - 1].video = await stop();
    note(`${id} pass ${n}`, JSON.stringify(res.passes[res.passes.length - 1]).slice(0, 600));
    if (n === 1) {
      const acc = (await find(`type == 'XCUIElementTypeButton' AND label == 'Accept'`))[0];
      if (acc) {
        await click(acc).catch(() => {});
        await sleep(1000);
      } else {
        break;
      }
    }
  }
  return res;
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}
function verdict(p) {
  if (p.error) return ['error', p.error];
  if (!p.apply) return ['error', 'Apply button not found in the accessibility tree'];
  if (p.applyTapClosedDrawer) return ['ok', 'Apply visible and tapping it closed the picker'];
  return ['bug', `Apply not usable: bottom ${Math.round(p.applyBottom)}pt, screen ${p.screenHeight}pt, toolbar top ${p.toolbarTop ?? 'n/a'}pt`];
}
function report(meta, results) {
  const rows = results.map((res) => res.passes.map((p) => {
    const [cls, why] = verdict(p);
    const img = (f, cap) => (f ? `<figure><a href="${esc(f)}"><img src="${esc(f)}" loading="lazy"></a><figcaption>${cap}</figcaption></figure>` : '');
    return `<section class="${cls}"><h2>${esc(res.layout)} &middot; ${esc(res.label)} <small>${esc(p.pass)}</small></h2>
<p class="v">${cls.toUpperCase()}: ${esc(why)}</p>
<div class="shots">${img(p.loadedShot, 'Loaded')}${img(p.openShot, 'Date picker open')}${img(p.afterShot, 'After tapping Apply')}${img(p.errorShot, 'Error state')}</div>
${p.video ? `<video controls preload="none" src="${esc(p.video)}"></video>` : ''}
<details><summary>Measurements</summary><pre>${esc(JSON.stringify(p, null, 2))}</pre></details></section>`;
  }).join('')).join('');
  const layouts = layoutResults.map((l) => `<figure><img src="${esc(l.screenshot)}"><figcaption>Settings: ${esc(l.layout)}<br><code>${esc(l.defaultsChanged.join(' | '))}</code></figcaption></figure>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Safari Sheet Probe</title>
<style>:root{--bg:#fff;--fg:#111;--mut:#666;--ok:#1b7f3b;--bug:#c62828;--err:#a15c00;--line:#ddd}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--fg:#eee;--mut:#aaa;--line:#333}}
body{background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;margin:0 auto;max-width:1200px;padding:16px}
section{border:1px solid var(--line);border-left:6px solid var(--line);border-radius:8px;padding:12px 16px;margin:16px 0}
section.ok{border-left-color:var(--ok)}section.bug{border-left-color:var(--bug)}section.error{border-left-color:var(--err)}
.v{font-weight:600}.ok .v{color:var(--ok)}.bug .v{color:var(--bug)}.error .v{color:var(--err)}
.shots{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:240px}figure img{width:100%;border:1px solid var(--line);border-radius:6px}
figcaption{font-size:12px;color:var(--mut)}video{max-width:320px;margin-top:8px}pre{overflow:auto;font-size:12px}small{color:var(--mut);font-weight:400}
code{word-break:break-all}</style></head><body>
<h1>iOS Safari date picker probe</h1>
<p>${esc(meta.device)} &middot; ${esc(meta.runtime)} &middot; ${esc(meta.xcode)} &middot; run ${esc(meta.run)} &middot; ${esc(meta.when)}</p>
<h2>Tab layout settings</h2><div class="shots">${layouts}</div>
${rows}</body></html>`;
}

async function main() {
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
  SCREEN = await http('GET', s('/window/rect'));
  note('session', SID, 'screen', SCREEN);

  const results = [];
  for (const layout of LAYOUTS) {
    try {
      await setLayout(layout);
    } catch (e) {
      note(`could not set layout ${layout}`, e.message);
      layoutResults.push({ layout, screenshot: null, defaultsChanged: [`FAILED: ${e.message}`] });
      continue;
    }
    for (const page of PAGES) {
      results.push(await scenario(layout, page));
      fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ layoutResults, results }, null, 2));
      fs.writeFileSync(path.join(OUT, 'index.html'), report({ device: process.env.DEVICE, runtime: process.env.RUNTIME, run: 'partial' }, results));
      fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n'));
    }
  }
  const meta = {
    device: process.env.DEVICE,
    runtime: process.env.RUNTIME,
    xcode: execFileSync('xcodebuild', ['-version'], { encoding: 'utf8' }).split('\n')[0],
    run: process.env.GITHUB_RUN_ID || 'local',
    when: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ meta, layoutResults, results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'index.html'), report(meta, results));
  await http('DELETE', s('')).catch(() => {});
}

main()
  .catch((e) => {
    note('FATAL', e.stack || e.message);
    process.exitCode = 1;
  })
  .finally(() => fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n')));
