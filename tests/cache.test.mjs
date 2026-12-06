import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { parse } from '../vendor/acorn.mjs';

const load = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
  .replace(/^import[\s\S]*?from ['"][^'"]+['"];\n/gm, '').replace(/^export /gm, '');
const manager = load('manage.js').split('// 权限弹窗')[0];
const ORIGIN = 'http://198.51.100.10';
const SOURCE = 'https://192.0.2.10';
const FP = '9ad31e451eb3dc38';

function locks() {
  const queues = new Map();
  return { async request(name, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (options.ifAvailable && queues.has(name)) return callback(null);
    const previous = queues.get(name) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => { release = resolve; });
    queues.set(name, next);
    await previous;
    try { return await callback({ name }); }
    finally { if (queues.get(name) === next) queues.delete(name); release(); }
  } };
}
function environment(initial = {}) {
  const store = { siteOrigins: [ORIGIN, SOURCE], ...initial };
  const files = new Map();
  let rules = [];
  const reloads = [];
  const noEvent = { addListener() {} };
  const chrome = {
    storage: { local: {
      async get(keys) {
        if (keys == null) return structuredClone(store);
        return structuredClone(Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in store).map((key) => [key, store[key]])));
      },
      async set(values) { Object.assign(store, structuredClone(values)); },
      async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key]; },
    }, onChanged: noEvent },
    permissions: { async contains() { return true; }, async getAll() { return { origins: [`${ORIGIN}/*`, `${SOURCE}/*`] }; } },
    declarativeNetRequest: {
      async getDynamicRules() { return structuredClone(rules); },
      async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
        const next = rules.filter((rule) => !removeRuleIds.includes(rule.id));
        for (const rule of addRules) { if (next.some((item) => item.id === rule.id)) throw new Error('duplicate rule ID'); next.push(structuredClone(rule)); }
        rules = next;
      },
    },
    action: { async setBadgeText() {}, onClicked: noEvent },
    runtime: { getURL(path) { return `chrome-extension://test/${path}`; }, onMessage: noEvent, onStartup: noEvent },
    tabs: { async reload(id) { reloads.push(id); } },
    webRequest: { onBeforeRequest: noEvent, onHeadersReceived: noEvent },
  };
  const dir = {
    async getFileHandle(name, { create = false } = {}) {
      if (!create && !files.has(name)) throw new Error('missing');
      return {
        async createWritable() { return { async write(data) { files.set(name, typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)); }, async close() {}, async abort() {} }; },
        async getFile() { return { async arrayBuffer() { return new Uint8Array(files.get(name)).buffer; } }; },
      };
    },
    async removeEntry(name) { files.delete(name); },
    async *values() { for (const name of files.keys()) yield { name, kind: 'file' }; },
  };
  const lockManager = locks();
  function context(background = false) {
    const elements = new Map();
    const ctx = vm.createContext({
      chrome, navigator: { locks: lockManager }, self: {}, URL, Uint8Array, TextEncoder, TextDecoder,
      crypto: webcrypto, AbortController, AbortSignal, Blob, parse, console, structuredClone,
      setTimeout, clearTimeout, setInterval, clearInterval, dir,
      document: { getElementById(id) { if (!elements.has(id)) elements.set(id, { style: {}, replaceChildren() {} }); return elements.get(id); } },
      async fetch(url) {
        const bytes = files.get(new URL(url).pathname.split('/').pop());
        if (!bytes) throw new Error('not found');
        return { ok: true, async arrayBuffer() { return new Uint8Array(bytes).buffer; } };
      },
    });
    vm.runInContext(load('common.js') + '\n' + (background ? load('background.js') : manager), ctx);
    return ctx;
  }
  return { store, files, chrome, dir, context, reloads, get rules() { return rules; }, set rules(value) { rules = value; } };
}
const evaluate = (ctx, code) => vm.runInContext(code, ctx);
const progressCode = '({importable:()=>false,stopped:false,done:0,total:1,saved:0,imported:0,tries:0,failed:[]})';

test('resources in /next/ and /static/ are accepted; origin and resource type are restricted', () => {
  const ctx = environment().context();
  assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}:80/next/js/app.js#x', '${ORIGIN}')`), `${ORIGIN}/next/js/app.js`);
  assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}/static/font.woff2')`), `${ORIGIN}/static/font.woff2`);
  assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}/api/query')`), null);
  assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}:8080/next/app.js', '${ORIGIN}')`), null);
});

test('background records HTTP /next/ assets but ignores unconfigured ports', async () => {
  const env = environment(); const ctx = env.context(true);
  await evaluate(ctx, 'migrated');
  await evaluate(ctx, `recordAsset({url:'${ORIGIN}/next/js/app.js',tabId:-1})`);
  await evaluate(ctx, `recordAsset({url:'${ORIGIN}:8080/next/js/app.js',tabId:-1})`);
  assert.equal(env.store[`seen:${ORIGIN}/next/js/app.js`], 1);
  assert.equal(env.store[`seen:${ORIGIN}:8080/next/js/app.js`], undefined);
});

test('configured origins preserve explicit ports and normalize default port 80', async () => {
  const env = environment(); const ctx = env.context();
  await evaluate(ctx, `registerOrigins(['${ORIGIN}:80','${ORIGIN}:8080'])`);
  assert.deepEqual(env.store.siteOrigins, [ORIGIN, `${ORIGIN}:8080`, SOURCE].sort());
});

test('ambiguous content hashes do not become a build fingerprint', () => {
  const ctx = environment().context();
  assert.equal(evaluate(ctx, `fingerprintOf(['${ORIGIN}/next/js/aaaaaaaaaaaaaaaa.js','${ORIGIN}/next/js/bbbbbbbbbbbbbbbb.js'])`), null);
  assert.equal(evaluate(ctx, `fingerprintOf(['${ORIGIN}/next/js/${FP}.js','${ORIGIN}/next/css/${FP}.css'])`), FP);
});

test('startup clears retired version records and keeps site state', async () => {
  const env = environment({ lastEtag: 'x', buildEtag: 'x', stale: true,
    [`lastEtag:${ORIGIN}`]: 'v1', [`buildEtag:${ORIGIN}`]: 'v1', [`versionUrl:${ORIGIN}`]: `${ORIGIN}/next/`, [`lastPage:${ORIGIN}`]: `${ORIGIN}/next/`,
    [`stale:${ORIGIN}`]: true, [`epoch:${ORIGIN}`]: 3, [`map:${ORIGIN}/next/app.js`]: 'app.js' });
  await evaluate(env.context(true), 'migrated');
  assert.ok(!Object.keys(env.store).some((key) => /^(?:lastEtag|buildEtag|versionUrl|lastPage)(?::|$)/.test(key)));
  assert.equal(env.store.stale, undefined);
  assert.equal(env.store['stale:undefined'], undefined);
  assert.equal(env.store[`stale:${ORIGIN}`], true);
  assert.equal(env.store[`epoch:${ORIGIN}`], 3);
  assert.equal(env.store[`map:${ORIGIN}/next/app.js`], 'app.js');
});

test('clearing a fingerprint clears every site showing it and leaves other builds alone', async () => {
  const OTHER = 'http://203.0.113.10';
  const hashed = (origin, hash) => [`${origin}/js/index.${hash}.js`, `${origin}/js/chunk.${hash}.js`];
  const [source, target, other] = [hashed(SOURCE, FP), hashed(ORIGIN, FP), hashed(OTHER, 'abcdef123456')];
  const onlyCleared = `${'a'.repeat(24)}.js`, usedByOther = `${'b'.repeat(24)}.js`;
  const lazy = `${SOURCE}/js/lazy.${FP}.js`;
  const urls = [...source, ...target, ...other];
  const env = environment({ siteOrigins: [ORIGIN, SOURCE, OTHER],
    shareRules: [{ fingerprint: FP, targets: [ORIGIN] }], fingerprintNames: { [FP]: 'Prod' },
    [`shareFingerprint:${ORIGIN}`]: FP, [`stale:${ORIGIN}`]: true, [`epoch:${ORIGIN}`]: 2, [`seen:${lazy}`]: 1,
    [`shared:${target[0]}`]: { fingerprint: FP, source: SOURCE },
    ...Object.fromEntries(urls.flatMap((url, index) => [[`map:${url}`, index < 3 ? onlyCleared : usedByOther], [`seen:${url}`, 1]])) });
  env.rules = urls.map((url, index) => ({ id: index + 1, condition: { urlFilter: `|${url}|` } }));
  env.files.set(onlyCleared, new Uint8Array([1]));
  env.files.set(usedByOther, new Uint8Array([2]));
  const ctx = env.context();
  evaluate(ctx, 'getCacheDir=async()=>dir');
  await evaluate(ctx, `getState().then(({sites})=>clearBuild(sites.find((site)=>site.origin==='${SOURCE}')))`);

  for (const url of [...source, ...target]) {
    assert.equal(env.store[`map:${url}`], undefined);
    assert.equal(env.store[`seen:${url}`], undefined);
  }
  assert.equal(env.store[`seen:${lazy}`], undefined, 'pending records go too, old URLs may be offline');
  assert.equal(env.store[`shared:${target[0]}`], undefined);
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], undefined);
  assert.equal(env.store[`stale:${ORIGIN}`], undefined);
  for (const url of other) {
    assert.equal(env.store[`map:${url}`], usedByOther);
    assert.equal(env.store[`seen:${url}`], 1);
  }
  assert.deepEqual(env.rules.map((rule) => rule.condition.urlFilter), other.map((url) => `|${url}|`));
  assert.deepEqual([...env.files.keys()], [usedByOther], 'a file another build still uses must survive');
  assert.deepEqual(env.store.shareRules, [{ fingerprint: FP, targets: [ORIGIN] }]);
  assert.deepEqual(env.store.fingerprintNames, { [FP]: 'Prod' });
  assert.equal(env.store[`epoch:${ORIGIN}`], 3);
  assert.equal(env.store[`epoch:${SOURCE}`], 1);
  assert.equal(env.store[`epoch:${OTHER}`], undefined);
  await assert.rejects(evaluate(ctx, `addRule('${source[0]}','${usedByOther}',{epoch:0},{size:1,sha256:'a'})`), /已放弃本次缓存/);
});

test('sites without a fingerprint clear only themselves', async () => {
  const mine = `${ORIGIN}/js/app.js`, theirs = `${SOURCE}/js/app.js`;
  const env = environment({ [`map:${mine}`]: 'mine.js', [`seen:${mine}`]: 1, [`map:${theirs}`]: 'theirs.js', [`seen:${theirs}`]: 1 });
  env.rules = [mine, theirs].map((url, index) => ({ id: index + 1, condition: { urlFilter: `|${url}|` } }));
  const ctx = env.context();
  evaluate(ctx, 'getCacheDir=async()=>dir');
  await evaluate(ctx, `getState().then(({sites})=>clearBuild(sites.find((site)=>site.origin==='${ORIGIN}')))`);
  assert.equal(env.store[`map:${mine}`], undefined);
  assert.equal(env.store[`map:${theirs}`], 'theirs.js');
  assert.deepEqual(env.rules.map((rule) => rule.id), [2]);
});

test('download finishing after invalidation cannot restore a redirect', async () => {
  const url = `${ORIGIN}/next/js/app.js`;
  const env = environment({ [`seen:${url}`]: 1 }); const ctx = env.context();
  let release, started;
  const ready = new Promise((r) => { started = r; });
  const gate = new Promise((r) => { release = r; });
  ctx.waitForWrite = async () => { started(); await gate; };
  evaluate(ctx, 'download=async()=>new TextEncoder().encode("const value=1;");const originalWrite=writeFile;writeFile=async(...args)=>{await originalWrite(...args);await waitForWrite();};');
  const task = evaluate(ctx, `var progress=${progressCode};captureFile(dir,1,'${url}',progress,{epoch:0})`);
  await ready;
  await evaluate(ctx, `withStateLock(()=>invalidateSiteState('${ORIGIN}'))`);
  release(); await task;
  assert.equal(env.rules.length, 0);
  assert.equal(env.store[`map:${url}`], undefined);
  assert.equal(env.store[`epoch:${ORIGIN}`], 1);
  assert.equal(evaluate(ctx, 'progress.failed.length'), 1);
});

test('two management pages allocate rules without ID collisions', async () => {
  const env = environment(); const a = env.context(), b = env.context();
  await Promise.all([
    evaluate(a, `addRule('${ORIGIN}/next/a.js','a.js',{epoch:0},{sha256:'a',size:1})`),
    evaluate(b, `addRule('${ORIGIN}/next/b.js','b.js',{epoch:0},{sha256:'b',size:1})`),
  ]);
  assert.deepEqual(env.rules.map((r) => r.id), [1, 2]);
});

test('operation lock rejects a second management action while the first is active', async () => {
  const env = environment(); const a = env.context(), b = env.context();
  let release; a.gate = new Promise((r) => { release = r; });
  const task = evaluate(a, 'withOperationLock(()=>gate)');
  await assert.rejects(evaluate(b, 'withOperationLock(()=>true)'), /另一个管理页/);
  release(); await task;
});

test('deleting one share rule removes only its files even if another rule targets the same site', async () => {
  const old = `${ORIGIN}/next/old.js`, newer = `${ORIGIN}/next/new.js`, own = `${ORIGIN}/next/own.js`;
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }, { fingerprint: 'aaaaaaaaaaaaaaaa', targets: [ORIGIN] }],
    [`shared:${old}`]: { fingerprint: FP, source: SOURCE }, [`map:${old}`]: 'old.js', [`shareFingerprint:${ORIGIN}`]: FP,
    [`shared:${newer}`]: { fingerprint: 'aaaaaaaaaaaaaaaa', source: SOURCE }, [`map:${newer}`]: 'new.js', [`map:${own}`]: 'own.js' });
  env.rules = [old, newer, own].map((url, i) => ({ id: i + 1, condition: { urlFilter: `|${url}|` } }));
  await evaluate(env.context(), `deleteRule('${FP}')`);
  assert.equal(env.store[`map:${old}`], undefined);
  assert.equal(env.store[`map:${newer}`], 'new.js');
  assert.equal(env.store[`map:${own}`], 'own.js');
  assert.deepEqual(env.rules.map((r) => r.id), [2, 3]);
});

test('legacy boolean sharing metadata is cleaned when its rule is removed', async () => {
  const url = `${ORIGIN}/next/old.js`;
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }], [`shared:${url}`]: 1, [`map:${url}`]: 'old.js', [`shareFingerprint:${ORIGIN}`]: FP });
  await evaluate(env.context(), `deleteRule('${FP}')`);
  assert.equal(env.store[`map:${url}`], undefined);
});

test('file validation repairs missing CSS and changed fonts; valid ESM is kept', async () => {
  const js = `${ORIGIN}/next/app.js`, css = `${ORIGIN}/next/app.css`, font = `${ORIGIN}/next/font.woff2`;
  const env = environment({ [`map:${js}`]: 'module.js', [`map:${css}`]: 'missing.css', [`shared:${css}`]: 1,
    [`map:${font}`]: 'font.woff2', 'fileMeta:font.woff2': { sha256: 'old', size: 3 } });
  env.files.set('module.js', new TextEncoder().encode('export const value=1;'));
  env.files.set('font.woff2', new Uint8Array([1, 2, 3]));
  const removed = await evaluate(env.context(), 'removeBrokenFiles()');
  assert.equal(removed, 2);
  assert.equal(env.store[`map:${js}`], 'module.js');
  assert.equal(env.store[`map:${css}`], undefined);
  assert.equal(env.store[`shared:${css}`], undefined);
  assert.equal(env.store[`seen:${font}`], 1);
});

test('invalid network JS never receives an active rule', async () => {
  const env = environment(); const ctx = env.context();
  evaluate(ctx, 'download=async()=>new TextEncoder().encode("const broken =");');
  await evaluate(ctx, `var progress=${progressCode};captureFile(dir,1,'${ORIGIN}/next/bad.js',progress,{epoch:0})`);
  assert.equal(env.rules.length, 0);
  assert.equal(env.files.size, 0);
  assert.match(evaluate(ctx, 'progress.failed[0]'), /语法校验失败/);
});

test('ESM relative imports and import.meta.url keep the original site base', () => {
  const ctx = environment().context();
  ctx.code = new TextEncoder().encode('import value from "./dep.js"; export { x } from "./x.js"; console.log(import.meta.url);');
  const result = evaluate(ctx, `prepareData('${ORIGIN}/next/app.js',code)`);
  const text = new TextDecoder().decode(result.bytes);
  assert.match(text, /http:\/\/198\.51\.100\.10\/next\/dep\.js/);
  assert.match(text, /http:\/\/198\.51\.100\.10\/next\/x\.js/);
  assert.ok(!text.includes('import.meta.url'));
  assert.equal(result.rebased, true);
});

test('different contents for the same URL receive different physical files', async () => {
  const ctx = environment().context();
  const names = await evaluate(ctx, `Promise.all([cacheFileName('${ORIGIN}/next/lang.js','old'),cacheFileName('${ORIGIN}/next/lang.js','new')])`);
  assert.notEqual(names[0], names[1]);
});

test('shared commit is rejected after source invalidation', async () => {
  const sourceUrl = `${SOURCE}/assets/app.js`, targetUrl = `${ORIGIN}/next/app.js`;
  const env = environment({ [`map:${sourceUrl}`]: 'source.js', [`epoch:${SOURCE}`]: 1 });
  await assert.rejects(evaluate(env.context(), `addRule('${targetUrl}','source.js',{epoch:0},{size:1,sha256:'a'}, {fingerprint:'${FP}',sourceOrigin:'${SOURCE}',sourceEpoch:0,sourceUrl:'${sourceUrl}',sourceFile:'source.js'})`), /共享来源已失效/);
  assert.equal(env.rules.length, 0);
});

test('CSS references include image-set, imports and escaped paths without changing content strings', () => {
  const ctx = environment().context();
  ctx.css = '@import "./theme.css"; /* url(keep.png) */ body{content:"url(keep.png)";background:image-set("./a.png" 1x,url(./b.png) 2x);mask:url(#icon);border-image:url(data:image/png;base64,abc)}';
  const result = evaluate(ctx, `absolutizeCss(css,'${ORIGIN}/next/css/main.css')`);
  assert.ok(result.includes(`@import "${ORIGIN}/next/css/theme.css"`));
  assert.ok(result.includes(`"${ORIGIN}/next/css/a.png"`));
  assert.ok(result.includes(`url("${ORIGIN}/next/css/b.png")`));
  assert.ok(result.includes('/* url(keep.png) */'));
  assert.ok(result.includes('content:"url(keep.png)"'));
  assert.ok(result.includes('url(#icon)'));
  assert.ok(result.includes('url(data:image/png;base64,abc)'));
});

test('dynamic literal imports in classic scripts keep their original URL base', () => {
  const ctx = environment().context();
  ctx.code = new TextEncoder().encode('import("./dep.js");');
  const result = evaluate(ctx, `prepareData('${ORIGIN}/next/app.js',code)`);
  assert.ok(new TextDecoder().decode(result.bytes).includes(`${ORIGIN}/next/dep.js`));
});

test('failed metadata commit rolls back the just-installed redirect', async () => {
  const env = environment(); const ctx = env.context();
  env.chrome.storage.local.set = async () => { throw new Error('storage quota'); };
  await assert.rejects(evaluate(ctx, `addRule('${ORIGIN}/next/a.js','a.js',{epoch:0},{sha256:'a',size:1})`), /storage quota/);
  assert.equal(env.rules.length, 0);
});

test('deleting a share rule cleans its fingerprint even when all shared files were already removed', async () => {
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }], [`shareFingerprint:${ORIGIN}`]: FP });
  await evaluate(env.context(), `deleteRule('${FP}')`);
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], undefined);
});

test('images are excluded regardless of URL naming, query strings or apparent content hashes', () => {
  const ctx = environment().context();
  for (const path of ['/captcha.png', '/captcha.png?t=123', '/api/code.jpg', '/challenge', '/assets/5a7321cba789ef01.png', '/static/logo.svg', '/avatar.webp']) {
    assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}${path}')`), null, path);
  }
  assert.equal(evaluate(ctx, `RESOURCE_TYPES.includes('image')`), false);
  assert.equal(evaluate(ctx, `assetUrl('${ORIGIN}/next/css/app.css')`), `${ORIGIN}/next/css/app.css`);
});

test('policy migration removes old image rules and records while preserving script rules and site settings', async () => {
  const image = `${ORIGIN}/captcha.png?t=1`, script = `${ORIGIN}/next/app.js`;
  const env = environment({ cachePolicyVersion: 1, [`map:${image}`]: 'old.png', [`seen:${image}`]: 1,
    [`shared:${image}`]: { fingerprint: FP, source: SOURCE }, 'fileMeta:old.png': { sha256: 'old' },
    [`map:${script}`]: 'app.js', [`seen:${script}`]: 1,
    fingerprintNames: { [FP]: 'production' }, shareRules: [{ fingerprint: FP, targets: [ORIGIN] }] });
  env.rules = [image, script].map((url, index) => ({ id: index + 1, action: { type: 'redirect', redirect: { extensionPath: `/cache/${index ? 'app.js' : 'old.png'}` } },
    condition: { urlFilter: `|${url}|`, resourceTypes: ['script', 'stylesheet', 'font', 'image'] } }));
  const ctx = env.context();
  await evaluate(ctx, 'initializeCachePolicy()');
  assert.equal(env.store[`map:${image}`], undefined);
  assert.equal(env.store[`seen:${image}`], undefined);
  assert.equal(env.store[`shared:${image}`], undefined);
  assert.equal(env.store['fileMeta:old.png'], undefined);
  assert.equal(env.store[`map:${script}`], 'app.js');
  assert.deepEqual(env.store.fingerprintNames, { [FP]: 'production' });
  assert.equal(env.store.shareRules.length, 1);
  assert.equal(env.rules.length, 1);
  assert.equal(env.rules[0].id, 2);
  assert.deepEqual(env.rules[0].condition.resourceTypes, ['script', 'stylesheet', 'font']);
  assert.equal(env.store[`epoch:${ORIGIN}`], 1);
  await evaluate(ctx, 'initializeCachePolicy()');
  assert.equal(env.store[`epoch:${ORIGIN}`], 1, 'migration must be idempotent');
});

test('legacy image-only rules are removed even if the URL has no image extension', async () => {
  const url = `${ORIGIN}/auth/challenge`;
  const env = environment({ [`map:${url}`]: 'old.data', [`seen:${url}`]: 1 });
  env.rules = [{ id: 1, action: { type: 'redirect', redirect: { extensionPath: '/cache/old.data' } }, condition: { urlFilter: `|${url}|`, resourceTypes: ['image'] } }];
  await evaluate(env.context(), 'initializeCachePolicy()');
  assert.equal(env.rules.length, 0);
  assert.equal(env.store[`map:${url}`], undefined);
  assert.equal(env.store[`seen:${url}`], undefined);
});

test('concurrent policy migrations apply once', async () => {
  const env = environment({ [`seen:${ORIGIN}/captcha.png`]: 1 });
  await Promise.all([evaluate(env.context(), 'initializeCachePolicy()'), evaluate(env.context(), 'initializeCachePolicy()')]);
  assert.equal(env.store[`epoch:${ORIGIN}`], 1);
});

test('rule submission cannot bypass the image policy', async () => {
  const env = environment();
  await assert.rejects(evaluate(env.context(), `addRule('${ORIGIN}/captcha.png','old.png',{epoch:0},{size:1,sha256:'old'})`), /图片保持站点原有加载方式/);
  assert.equal(env.rules.length, 0);
});

test('capture never fetches a captcha, avoiding challenge regeneration during cache updates', async () => {
  const env = environment(); const ctx = env.context();
  evaluate(ctx, 'var downloads=0;download=async()=>{downloads++;return new Uint8Array([1]);};');
  await evaluate(ctx, `var progress=${progressCode};captureFile(dir,1,'${ORIGIN}/captcha.png',progress,{epoch:0})`);
  assert.equal(evaluate(ctx, 'downloads'), 0);
  assert.equal(env.files.size, 0);
  assert.equal(env.rules.length, 0);
});

test('sharing skips image entries from legacy snapshots', async () => {
  const image = `${SOURCE}/assets/logo.png`;
  const env = environment({ 'fileMeta:old.png': { sha256: 'old', size: 1 } }); const ctx = env.context();
  const shared = await evaluate(ctx, `shareTo(dir,{origin:'${SOURCE}',epoch:0,files:['${image}']},{origin:'${ORIGIN}',epoch:0},{'${image}':'old.png'},'${FP}')`);
  assert.equal(shared, 0);
  assert.equal(env.rules.length, 0);
});

test('page scanning does not requeue fixed or nonce captcha image URLs', async () => {
  const env = environment(); const ctx = env.context();
  env.chrome.tabs.query = async () => [{ id: 1, url: `${ORIGIN}/next/` }];
  evaluate(ctx, `runInPage=async()=>[{result:{resources:['${ORIGIN}/captcha.png','${ORIGIN}/captcha.png?t=2','${ORIGIN}/next/app.js']}}];`);
  await evaluate(ctx, 'scanOpenPages()');
  assert.equal(env.store[`seen:${ORIGIN}/captcha.png`], undefined);
  assert.equal(env.store[`seen:${ORIGIN}/captcha.png?t=2`], undefined);
  assert.equal(env.store[`seen:${ORIGIN}/next/app.js`], 1);
});

test('shared target input distinguishes protocols and non-default ports; bare hosts mean HTTPS', () => {
  const ctx = environment().context();
  assert.equal(evaluate(ctx, `parseOrigin('192.0.2.10')`), SOURCE);
  assert.equal(evaluate(ctx, `parseOrigin('https://192.0.2.10:443')`), SOURCE);
  assert.equal(evaluate(ctx, `parseOrigin('http://192.0.2.10:80')`), 'http://192.0.2.10');
  assert.equal(evaluate(ctx, `parseOrigin('https://192.0.2.10:8443')`), 'https://192.0.2.10:8443');
  assert.equal(evaluate(ctx, `siteLabel('${SOURCE}')`), SOURCE);
  assert.throws(() => evaluate(ctx, `parseOrigin('https://192.0.2.10:*')`));
});

test('editing a shared rule replaces targets and revokes only removed shared files', async () => {
  const shared = `${ORIGIN}/next/shared.js`, own = `${ORIGIN}/next/own.js`, retained = `${SOURCE}/assets/keep.js`;
  const next = 'https://198.51.100.10:8443';
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN, SOURCE] }],
    fingerprintNames: { [FP]: 'old name' },
    [`map:${shared}`]: 'shared.js', [`shared:${shared}`]: { fingerprint: FP, source: SOURCE },
    [`map:${own}`]: 'own.js', [`map:${retained}`]: 'keep.js', [`shared:${retained}`]: { fingerprint: FP, source: ORIGIN },
    [`shareFingerprint:${ORIGIN}`]: FP, [`shareFingerprint:${SOURCE}`]: FP });
  env.rules = [shared, own, retained].map((url, index) => ({ id: index + 1, condition: { urlFilter: `|${url}|` } }));
  await evaluate(env.context(), `storeShareRule({fingerprint:'${FP}',targets:['${next}','${SOURCE}'],note:'renamed'},
    {fingerprint:'${FP}',targets:['${ORIGIN}','${SOURCE}'],note:'old name'})`);
  assert.deepEqual(env.store.shareRules[0].targets, [next, SOURCE]);
  assert.equal(env.store[`map:${shared}`], undefined);
  assert.equal(env.store[`map:${own}`], 'own.js');
  assert.equal(env.store[`map:${retained}`], 'keep.js');
  assert.equal(env.store[`shared:${retained}`].fingerprint, FP);
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], undefined);
  assert.equal(env.store[`shareFingerprint:${SOURCE}`], FP);
  assert.equal(env.store[`epoch:${ORIGIN}`], 1);
  assert.equal(env.store[`epoch:${SOURCE}`], undefined);
  assert.ok(env.store.siteOrigins.includes(next));
  assert.equal(env.store.fingerprintNames[FP], 'renamed');
  assert.deepEqual(env.rules.map((rule) => rule.id), [2, 3]);
});

test('editing a rule preserves files from another fingerprint on a removed target', async () => {
  const other = 'aaaaaaaaaaaaaaaa'; const url = `${ORIGIN}/next/other.js`;
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }, { fingerprint: other, targets: [ORIGIN] }],
    [`map:${url}`]: 'other.js', [`shared:${url}`]: { fingerprint: other, source: SOURCE }, [`shareFingerprint:${ORIGIN}`]: other });
  await evaluate(env.context(), `storeShareRule({fingerprint:'${FP}',targets:['${SOURCE}'],note:''}, {fingerprint:'${FP}',targets:['${ORIGIN}'],note:''})`);
  assert.equal(env.store[`map:${url}`], 'other.js');
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], other);
  assert.equal(env.store.shareRules[1].targets[0], ORIGIN);
});

test('creating with an existing fingerprint still adds targets; editing can clear its note', async () => {
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }], fingerprintNames: { [FP]: 'name' } }); const ctx = env.context();
  await evaluate(ctx, `storeShareRule({fingerprint:'${FP}',targets:['${SOURCE}'],note:''})`);
  assert.deepEqual(env.store.shareRules[0].targets, [ORIGIN, SOURCE]);
  assert.equal(env.store.fingerprintNames[FP], 'name');
  await evaluate(ctx, `storeShareRule({fingerprint:'${FP}',targets:['${ORIGIN}','${SOURCE}'],note:''}, {fingerprint:'${FP}',targets:['${ORIGIN}','${SOURCE}'],note:'name'})`);
  assert.equal(env.store.fingerprintNames[FP], undefined);
});

test('editing a stale rule snapshot fails before any cleanup or target changes', async () => {
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN, SOURCE] }], [`map:${ORIGIN}/next/own.js`]: 'own.js' });
  await assert.rejects(evaluate(env.context(), `storeShareRule({fingerprint:'${FP}',targets:['${SOURCE}'],note:''}, {fingerprint:'${FP}',targets:['${ORIGIN}'],note:''})`), /其他管理页修改或删除/);
  assert.deepEqual(env.store.shareRules[0].targets, [ORIGIN, SOURCE]);
  assert.equal(env.store[`map:${ORIGIN}/next/own.js`], 'own.js');
  assert.equal(env.store[`epoch:${ORIGIN}`], undefined);
});

test('editing with missing permissions leaves the original shared rule intact', async () => {
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }] });
  env.chrome.permissions.contains = async () => false;
  await assert.rejects(evaluate(env.context(), `storeShareRule({fingerprint:'${FP}',targets:['${SOURCE}'],note:''}, {fingerprint:'${FP}',targets:['${ORIGIN}'],note:''})`), /没有获得站点访问权限/);
  assert.deepEqual(env.store.shareRules[0].targets, [ORIGIN]);
});

test('editing a target list does not overwrite a note renamed elsewhere', async () => {
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }], fingerprintNames: { [FP]: 'new elsewhere' } }); const ctx = env.context();
  await evaluate(ctx, `storeShareRule({fingerprint:'${FP}',targets:['${ORIGIN}','${SOURCE}'],note:'old'}, {fingerprint:'${FP}',targets:['${ORIGIN}'],note:'old'})`);
  assert.equal(env.store.fingerprintNames[FP], 'new elsewhere');
  await assert.rejects(evaluate(ctx, `storeShareRule({fingerprint:'${FP}',targets:['${ORIGIN}'],note:'my rename'}, {fingerprint:'${FP}',targets:['${ORIGIN}','${SOURCE}'],note:'old'})`), /备注已被修改/);
  assert.deepEqual(env.store.shareRules[0].targets, [ORIGIN, SOURCE]);
});

test('new group input generates unique identifiers without inspecting any site', () => {
  const env = environment(); const ctx = env.context();
  ctx.targetText = `${ORIGIN}\n${SOURCE}`;
  evaluate(ctx, "$('rule-fingerprint').value='';$('rule-targets').value=targetText;$('rule-note').value='qt-new';");
  const first = evaluate(ctx, 'parseRule()'), second = evaluate(ctx, 'parseRule()');
  assert.match(first.fingerprint, /^[0-9a-f]{32}$/);
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(first.generated, true);
  assert.equal(first.newGroup, true);
  assert.equal(first.note, 'qt-new');
  assert.equal(env.store.shareRules, undefined, 'generating an identifier must not save a draft');
});

test('selecting an old fingerprint uses it unchanged and does not generate an identifier', () => {
  const ctx = environment().context();
  ctx.crypto = { randomUUID() { throw new Error('must not generate'); } };
  evaluate(ctx, `$('rule-fingerprint').value='${FP}';$('rule-targets').value='${ORIGIN}';$('rule-note').value='';`);
  const rule = evaluate(ctx, 'parseRule()');
  assert.equal(rule.fingerprint, FP);
  assert.equal(rule.generated, undefined);
});

test('new groups are stored independently from actual build fingerprints and keep their display name', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const env = environment({ [`seen:${SOURCE}/js/a.${FP}.js`]: 1, [`seen:${SOURCE}/js/b.${FP}.js`]: 1 }); const ctx = env.context();
  await evaluate(ctx, `storeShareRule({fingerprint:'${group}',targets:['${ORIGIN}','${SOURCE}'],note:'qt-new',generated:true,newGroup:true})`);
  assert.equal(env.store.shareRules[0].generated, true);
  assert.equal(env.store.fingerprintNames[group], 'qt-new');
  const site = await evaluate(ctx, `getState().then(({sites})=>sites.find(site=>site.origin==='${SOURCE}'))`);
  assert.equal(site.groupFingerprint, group);
  assert.equal(site.fingerprint, FP);
});

test('joining an existing generated group appends targets without creating another group', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const env = environment({ shareRules: [{ fingerprint: group, generated: true, targets: [SOURCE] }], fingerprintNames: { [group]: 'qt-new' } });
  const result = await evaluate(env.context(), `storeShareRule({fingerprint:'${group}',targets:['${ORIGIN}'],note:''})`);
  assert.equal(env.store.shareRules.length, 1);
  assert.deepEqual(env.store.shareRules[0].targets, [SOURCE, ORIGIN]);
  assert.equal(result.rule.generated, true);
  assert.equal(env.store.fingerprintNames[group], 'qt-new');
});

test('generated groups share files even when sites have no uniform build hash', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const sourceUrl = `${SOURCE}/js/app.js`, targetUrl = `${ORIGIN}/js/app.js`;
  const env = environment({ shareRules: [{ fingerprint: group, generated: true, targets: [SOURCE, ORIGIN] }],
    [`map:${sourceUrl}`]: 'source.js', 'fileMeta:source.js': { sha256: 'test', size: 1 } }); const ctx = env.context();
  assert.equal(await evaluate(ctx, 'applyShareRules(dir)'), 1);
  assert.equal(env.store[`map:${targetUrl}`], 'source.js');
  assert.equal(env.store[`shareGroup:${ORIGIN}`], group);
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], undefined, 'random group ID is not a build hash');
  assert.equal(env.store[`shared:${targetUrl}`].generated, true);
  assert.equal(env.rules.length, 1);
});

test('generated groups use the source build hash for upgrade protection instead of their random ID', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const sourceUrls = ['a', 'b'].map((name) => `${SOURCE}/js/${name}.${FP}.js`);
  const env = environment({ shareRules: [{ fingerprint: group, generated: true, targets: [SOURCE, ORIGIN] }],
    ...Object.fromEntries(sourceUrls.map((url, index) => [`map:${url}`, `source-${index}.js`])),
    'fileMeta:source-0.js': { sha256: 'a', size: 1 }, 'fileMeta:source-1.js': { sha256: 'b', size: 1 } });
  await evaluate(env.context(), 'applyShareRules(dir)');
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], FP);
  assert.equal(env.store[`shareGroup:${ORIGIN}`], group);
  const bg = env.context(true);
  await evaluate(bg, 'migrated');
  for (const url of sourceUrls) await evaluate(bg, `recordAsset({url:'${url.replace(SOURCE, ORIGIN)}',tabId:-1})`);
  assert.equal(env.store[`stale:${ORIGIN}`], false);
  assert.equal(env.rules.length, 2);
  for (const name of ['one', 'two', 'three']) await evaluate(bg, `recordAsset({url:'${ORIGIN}/js/${name}.aaaaaaaaaaaaaaaa.js',tabId:-1})`);
  assert.equal(env.store[`stale:${ORIGIN}`], true);
  assert.equal(env.store[`shareBlocked:${ORIGIN}`], group);
  assert.equal(env.store[`shareGroup:${ORIGIN}`], undefined);
  assert.equal(env.rules.length, 0);
});

test('generated group sources stay inside the chosen group and prefer a matching known build', () => {
  const ctx = environment().context();
  ctx.sites = [
    { origin: ORIGIN, fingerprint: FP, observedFingerprint: FP },
    { origin: SOURCE, fingerprint: FP, cached: 2 },
    { origin: 'http://203.0.113.10', fingerprint: 'aaaaaaaaaaaaaaaa', cached: 100 },
    { origin: 'http://203.0.113.20', fingerprint: FP, cached: 1000 },
  ];
  const source = evaluate(ctx, `shareSource(sites,'${ORIGIN}','random',['${ORIGIN}','${SOURCE}','http://203.0.113.10'])`);
  assert.equal(source.origin, SOURCE);
  assert.equal(evaluate(ctx, `incompatibleShare({generated:true,fingerprint:'random'},{fingerprint:'aaaaaaaaaaaaaaaa'},{fingerprint:'${FP}'})`), true);
});

test('deleting a generated group clears expected build tracking while keeping self-downloaded files', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const shared = `${ORIGIN}/js/shared.js`, own = `${ORIGIN}/js/own.js`;
  const env = environment({ shareRules: [{ fingerprint: group, generated: true, targets: [ORIGIN, SOURCE] }],
    [`map:${shared}`]: 'shared.js', [`shared:${shared}`]: { fingerprint: group, generated: true, source: SOURCE },
    [`map:${own}`]: 'own.js', [`shareFingerprint:${ORIGIN}`]: FP, [`shareGroup:${ORIGIN}`]: group });
  await evaluate(env.context(), `deleteRule('${group}')`);
  assert.equal(env.store[`map:${shared}`], undefined);
  assert.equal(env.store[`map:${own}`], 'own.js');
  assert.equal(env.store[`shareFingerprint:${ORIGIN}`], undefined);
  assert.equal(env.store[`shareGroup:${ORIGIN}`], undefined);
});

test('a site cannot silently join a second explicit group', async () => {
  const group = '1234567890abcdef1234567890abcdef';
  const env = environment({ shareRules: [{ fingerprint: FP, targets: [ORIGIN] }] });
  await assert.rejects(evaluate(env.context(), `storeShareRule({fingerprint:'${group}',targets:['${ORIGIN}'],note:'new',generated:true,newGroup:true})`), /已属于/);
  assert.equal(env.store.shareRules.length, 1);
  assert.equal(env.store.fingerprintNames, undefined);
});

test('clearing a generated group uses group membership rather than matching unrelated build hashes', async () => {
  const group = '1234567890abcdef1234567890abcdef', other = 'http://203.0.113.30';
  const url = (origin, part) => `${origin}/js/${part}.${FP}.js`;
  const env = environment({ siteOrigins: [SOURCE, ORIGIN, other],
    shareRules: [{ fingerprint: group, generated: true, targets: [SOURCE, ORIGIN] }],
    ...Object.fromEntries([SOURCE, ORIGIN, other].flatMap((origin) => ['a', 'b'].map((part) => [`map:${url(origin, part)}`, 'common.js']))) });
  env.files.set('common.js', new Uint8Array([1]));
  const ctx = env.context(); evaluate(ctx, 'getCacheDir=async()=>dir;');
  await evaluate(ctx, `getState().then(({sites})=>clearBuild(sites.find(site=>site.origin==='${SOURCE}')))`);
  assert.equal(env.store[`map:${url(SOURCE, 'a')}`], undefined);
  assert.equal(env.store[`map:${url(ORIGIN, 'a')}`], undefined);
  assert.equal(env.store[`map:${url(other, 'a')}`], 'common.js');
  assert.equal(env.files.size, 1);
});
