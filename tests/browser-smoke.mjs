// 在独立临时扩展及浏览器配置中验证，不读取或修改用户正在使用的缓存。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.CACHE_PLAYWRIGHT ? pathToFileURL(process.env.CACHE_PLAYWRIGHT).href : 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cache-extension-smoke-'));
const extension = path.join(temp, 'extension');
await fs.mkdir(path.join(extension, 'cache'), { recursive: true });
for (const file of ['common.js', 'background.js', 'manage.js', 'manage.html']) await fs.copyFile(path.join(root, file), path.join(extension, file));
await fs.cp(path.join(root, 'vendor'), path.join(extension, 'vendor'), { recursive: true });
await fs.cp(path.join(root, 'icons'), path.join(extension, 'icons'), { recursive: true });
let revision = 1;
const requests = new Map();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');
const server = http.createServer((req, res) => {
  requests.set(req.url, (requests.get(req.url) || 0) + 1);
  // 不发 ETag：插件不依赖版本响应头。
  const respond = (type, body) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  if (req.url === '/') return respond('text/html', '<script>location.replace("/next/")</script>');
  if (req.url === '/next/') return respond('text/html', '<!doctype html><link rel="icon" href="data:,"><link rel="stylesheet" href="/next/css/app.css"><script src="/next/js/app.js"></script><script type="module" src="/static/modules/entry.js"></script><img id="pixel" src="/next/img/pixel.png"><img id="captcha" src="/captcha.png"><img id="nonce-captcha" src="/challenge.png?t=1">');
  if (req.url === '/next/js/app.js') return respond('text/javascript', `window.classicVersion=${revision};`);
  if (req.url === '/static/modules/entry.js') return respond('text/javascript', 'import { answer } from "./dep.js"; window.moduleOK=answer; window.moduleBase=import.meta.url;');
  if (req.url === '/static/modules/dep.js') return respond('text/javascript', 'export const answer=42;');
  if (req.url === '/next/css/app.css') return respond('text/css', 'body{background-image:url("../img/pixel.png")}');
  if (req.url === '/next/img/pixel.png') return respond('image/png', png);
  if (req.url === '/captcha.png' || req.url.startsWith('/challenge.png?')) {
    const count = requests.get(req.url);
    return respond('image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" width="${100 + count}" height="20"><text y="15">code ${count}</text></svg>`);
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
// 两个站点跑同一构建：按指纹清空时应该一起清。
const BUILD = 'abcdef1234567890';
const buildHits = new Map();
const buildServers = [0, 1].map(() => http.createServer((req, res) => {
  buildHits.set(req.url, (buildHits.get(req.url) || 0) + 1);
  if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); return res.end(`<!doctype html><link rel="icon" href="data:,"><script src="/js/a.${BUILD}.js"></script><script src="/js/b.${BUILD}.js"></script>`); }
  if (/^\/js\/[ab]\./.test(req.url)) { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); return res.end(`window.loaded=(window.loaded||0)+1; // ${req.socket.localPort}`); }
  res.writeHead(404); res.end();
}));
await Promise.all(buildServers.map((item) => new Promise((resolve) => item.listen(0, '127.0.0.1', resolve))));
const buildOrigins = buildServers.map((item) => `http://127.0.0.1:${item.address().port}`);
const realTarget = process.env.CACHE_SMOKE_TARGET;
const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
manifest.host_permissions ??= [];
const sharedTarget = 'https://192.0.2.10';
manifest.host_permissions.push(`${origin}/*`, `${sharedTarget}/*`, ...buildOrigins.map((item) => `${item}/*`));
const editedOrigin = 'https://127.0.0.1:8443';
manifest.host_permissions.push(`${editedOrigin}/*`);
if (realTarget) manifest.host_permissions.push(`${new URL(realTarget).origin}/*`);
await fs.writeFile(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
await fs.appendFile(path.join(extension, 'manage.js'), '\nglobalThis.__cacheTest={scanOpenPages,getState,initializeCachePolicy,setDir(dir){getCacheDir=async()=>dir;}};\n');
let context;
try {
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
    headless: true, executablePath: process.env.CACHE_CHROME,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-proxy-server'],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin, { waitUntil: 'load' });
  await page.waitForFunction(() => window.moduleOK === 42);
  const manager = await context.newPage();
  manager.on('pageerror', (error) => errors.push(error.message));
  await manager.exposeFunction('__fixtureIO', async ({ op, name, base64 }) => {
    if (name && (name.includes('/') || name.includes('\\'))) throw new Error('invalid filename');
    const file = name ? path.join(extension, 'cache', name) : null;
    if (op === 'write') return fs.writeFile(file, Buffer.from(base64, 'base64'));
    if (op === 'read') return (await fs.readFile(file)).toString('base64');
    if (op === 'remove') return fs.unlink(file);
    if (op === 'list') return fs.readdir(path.join(extension, 'cache'));
  });
  await manager.goto(`chrome-extension://${id}/manage.html`);
  await manager.waitForFunction(() => window.__cacheTest && document.getElementById('total-sites').textContent !== '-');
  await manager.evaluate(() => {
    const io = window.__fixtureIO;
    window.__cacheTest.setDir({
      async getFileHandle(name, { create = false } = {}) {
        if (!create) await io({ op: 'read', name });
        return {
          async createWritable() { return { async write(data) { const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data); await io({ op: 'write', name, base64: bytes.toBase64() }); }, async close() {}, async abort() {} }; },
          async getFile() { return new File([Uint8Array.fromBase64(await io({ op: 'read', name }))], name); },
        };
      },
      async removeEntry(name) { await io({ op: 'remove', name }); },
      async *values() { for (const name of await io({ op: 'list' })) yield { name, kind: 'file' }; },
    });
  });
  // 模拟 1.7.0 已持久化的图片规则，升级必须撤销它，不能继续显示旧验证码。
  const legacyImage = 'aaaaaaaaaaaaaaaaaaaaaaaa.png';
  await fs.writeFile(path.join(extension, 'cache', legacyImage), png);
  await manager.evaluate(async ({ origin, legacyImage }) => {
    const url = `${origin}/captcha.png`;
    await chrome.storage.local.set({ cachePolicyVersion: 1, [`map:${url}`]: legacyImage, [`seen:${url}`]: 1,
      [`shared:${url}`]: { fingerprint: '9ad31e451eb3dc38', source: origin }, [`fileMeta:${legacyImage}`]: { size: 1, sha256: 'old' } });
    await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 100, priority: 1,
      action: { type: 'redirect', redirect: { extensionPath: `/cache/${legacyImage}` } },
      condition: { urlFilter: `|${url}|`, resourceTypes: ['script', 'stylesheet', 'font', 'image'] } }] });
    await window.__cacheTest.initializeCachePolicy();
    if ((await chrome.declarativeNetRequest.getDynamicRules()).length) throw new Error('旧图片规则未移除');
    if ((await chrome.storage.local.get(`map:${url}`))[`map:${url}`]) throw new Error('旧图片映射未移除');
  }, { origin, legacyImage });
  console.log('image policy migration: persisted captcha redirect removed');
  const update = async () => {
    await manager.locator('#update').click();
    await manager.waitForFunction(() => !document.getElementById('update').disabled, { timeout: 60000 });
    const status = await manager.locator('#status').innerText();
    assert.match(status, /^完成/);
    assert.match(status, /失败或跳过 0/, await manager.locator('#failed').textContent());
    return status;
  };
  const captchaBefore = requests.get('/captcha.png');
  const nonceBefore = requests.get('/challenge.png?t=1');
  console.log('initial update:', await update());
  assert.equal(requests.get('/captcha.png'), captchaBefore, 'cache update must not regenerate a fixed-URL captcha');
  assert.equal(requests.get('/challenge.png?t=1'), nonceBefore, 'cache update must not regenerate a nonce captcha');
  const rules = await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  assert.equal(rules.length, 4);
  assert.ok(rules.every((rule) => !rule.condition.resourceTypes.includes('image')));
  assert.ok(rules.some((rule) => rule.condition.urlFilter.includes('/next/js/')));
  const before = requests.get('/next/js/app.js');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.classicVersion === 1 && window.moduleOK === 42);
  assert.equal(requests.get('/next/js/app.js'), before, 'cached classic script should not reach server');
  assert.equal(await page.evaluate(() => window.moduleBase), `${origin}/static/modules/entry.js`);
  assert.equal(await page.locator('#pixel').evaluate((img) => img.naturalWidth), 1);
  assert.equal(requests.get('/captcha.png'), captchaBefore + 1, 'captcha must reach server on reload');
  assert.equal(requests.get('/challenge.png?t=1'), nonceBefore + 1, 'nonce captcha must reach server on reload');
  assert.equal(await page.locator('#captcha').evaluate((img) => img.naturalWidth), 100 + captchaBefore + 1);
  assert.equal(await page.locator('#nonce-captcha').evaluate((img) => img.naturalWidth), 100 + nonceBefore + 1);
  const stateAfterReload = await manager.evaluate(() => window.__cacheTest.getState());
  assert.ok(Object.keys(stateAfterReload.map).every((url) => !/\.(?:png|svg)(?:[?#]|$)/.test(url)));
  console.log('cached reload: JS/CSS/ESM stay cached; fixed and nonce captchas load fresh from server');
  // 验证真实表单：编辑、取消、协议/端口替换，以及撤销旧目标的共享缓存。
  const fingerprint = '9ad31e451eb3dc38';
  const oldSharedUrl = `${origin}/shared.${fingerprint}.js`;
  const ownUrl = `${origin}/next/js/app.js`;
  await manager.evaluate(async ({ origin, sharedTarget, oldSharedUrl, ownUrl, fingerprint }) => {
    const all = await chrome.storage.local.get(null);
    const file = all[`map:${ownUrl}`];
    await chrome.storage.local.set({ shareRules: [{ fingerprint, targets: [origin, sharedTarget] }],
      fingerprintNames: { [fingerprint]: '测试共享' }, [`map:${oldSharedUrl}`]: file,
      [`shared:${oldSharedUrl}`]: { fingerprint, source: sharedTarget }, [`shareFingerprint:${origin}`]: fingerprint });
    await chrome.declarativeNetRequest.updateDynamicRules({ addRules: [{ id: 100, priority: 1,
      action: { type: 'redirect', redirect: { extensionPath: `/cache/${file}` } },
      condition: { urlFilter: `|${oldSharedUrl}|`, resourceTypes: ['script', 'stylesheet', 'font'] } }] });
  }, { origin, sharedTarget, oldSharedUrl, ownUrl, fingerprint });
  await manager.waitForFunction(() => document.querySelector('.rule-edit'));
  assert.ok((await manager.locator('.chips').innerText()).includes(sharedTarget));
  await manager.locator('.rule-edit').click();
  assert.equal(await manager.locator('#rule-fingerprint').isDisabled(), true);
  assert.equal(await manager.locator('#rule-targets').inputValue(), `${origin}\n${sharedTarget}`);
  assert.equal(await manager.locator('#rule-save').innerText(), '保存修改');
  await manager.locator('#rule-targets').fill(editedOrigin);
  await manager.locator('#rule-cancel').click();
  assert.equal(await manager.locator('#rule-fingerprint').isDisabled(), false);
  assert.equal(await manager.locator('#rule-targets').inputValue(), '');
  const afterCancel = await manager.evaluate(() => chrome.storage.local.get('shareRules'));
  assert.equal(afterCancel.shareRules[0].targets[0], origin);
  await manager.locator('.rule-edit').click();
  await manager.locator('#rule-targets').fill(`${editedOrigin}\n${sharedTarget}`);
  await manager.locator('#rule-note').fill('测试共享已修改');
  await manager.locator('#rule-save').click();
  await manager.waitForFunction(() => document.getElementById('status').textContent.startsWith('修改已保存') && !document.getElementById('update').disabled);
  const afterEdit = await manager.evaluate(() => chrome.storage.local.get(null));
  assert.deepEqual(afterEdit.shareRules[0].targets, [editedOrigin, sharedTarget]);
  assert.equal(afterEdit[`map:${oldSharedUrl}`], undefined);
  assert.ok(afterEdit[`map:${ownUrl}`], 'self-downloaded file must remain cached');
  assert.equal(afterEdit.fingerprintNames[fingerprint], '测试共享已修改');
  const rulesAfterEdit = await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  assert.ok(!rulesAfterEdit.some((rule) => rule.condition.urlFilter === `|${oldSharedUrl}|`));
  assert.equal(rulesAfterEdit.length, 4);
  assert.ok((await manager.locator('.chips').innerText()).includes(editedOrigin));
  console.log('share rule editor: cancel, explicit schemes, protocol/port replacement and cleanup passed');
  const toggle = manager.locator('.site').filter({ hasText: origin }).locator('input[type=checkbox]');
  await toggle.uncheck();
  await manager.waitForFunction(() => !document.getElementById('update').disabled);
  assert.equal((await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())).length, 0);
  assert.equal((await fs.readdir(path.join(extension, 'cache'))).length, 4);
  await toggle.check();
  await manager.waitForFunction(() => !document.getElementById('update').disabled);
  assert.match(await manager.locator('#status').innerText(), /^已打开/);
  assert.equal((await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())).length, 4);
  console.log('site toggle: rules disabled/restored with files preserved');
  // 不检测站点版本：站点更新后继续用缓存，由用户清空后换新版本。
  revision = 2;
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.moduleOK === 42);
  assert.equal(await page.evaluate(() => window.classicVersion), 1);
  assert.equal((await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())).length, 4);
  const state = await manager.evaluate(() => window.__cacheTest.getState());
  assert.equal(state.sites.find((site) => site.origin === origin).stale, false);
  console.log('site update: cache kept until the user clears it');
  await manager.locator('#clear').click();
  await manager.waitForFunction(() => !document.getElementById('clear').disabled);
  assert.match(await manager.locator('#status').innerText(), /^已清空/);
  assert.equal((await fs.readdir(path.join(extension, 'cache'))).length, 0);
  assert.equal((await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())).length, 0);
  console.log('clear: rules and physical cache files removed');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.classicVersion === 2);
  console.log('rebuild:', await update());
  const afterRebuild = requests.get('/next/js/app.js');
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.classicVersion === 2 && window.moduleOK === 42);
  assert.equal(requests.get('/next/js/app.js'), afterRebuild, 'rebuilt cache should serve the new version');
  console.log('rebuilt cache serves the new version');
  // 新分组无需打开站点或读取资源；旧分组直接下拉选择后追加站点。
  const groupRequestsBefore = [...buildHits.values()].reduce((sum, count) => sum + count, 0);
  await manager.locator('#rule-fingerprint').selectOption('');
  await manager.locator('#rule-note').fill('qt-new');
  await manager.locator('#rule-targets').fill(buildOrigins[0]);
  await manager.locator('#rule-save').click();
  await manager.waitForFunction(() => document.getElementById('status').textContent.startsWith('规则已保存') && !document.getElementById('update').disabled);
  const afterNewGroup = await manager.evaluate(() => chrome.storage.local.get(['shareRules', 'fingerprintNames']));
  const newGroup = afterNewGroup.shareRules.find((rule) => afterNewGroup.fingerprintNames[rule.fingerprint] === 'qt-new');
  assert.match(newGroup.fingerprint, /^[0-9a-f]{32}$/);
  assert.equal(newGroup.generated, true);
  assert.notEqual(newGroup.fingerprint, BUILD);
  assert.deepEqual(newGroup.targets, [buildOrigins[0]]);
  assert.equal([...buildHits.values()].reduce((sum, count) => sum + count, 0), groupRequestsBefore);
  await manager.locator('#rule-fingerprint').selectOption(newGroup.fingerprint);
  assert.equal(await manager.locator('#rule-note').inputValue(), 'qt-new');
  await manager.locator('#rule-targets').fill(buildOrigins[1]);
  await manager.locator('#rule-save').click();
  await manager.waitForFunction(async ({ fingerprint, origin }) => {
    const { shareRules = [] } = await chrome.storage.local.get('shareRules');
    return shareRules.find((rule) => rule.fingerprint === fingerprint)?.targets.includes(origin) && !document.getElementById('update').disabled;
  }, { fingerprint: newGroup.fingerprint, origin: buildOrigins[1] });
  const afterJoin = await manager.evaluate(() => chrome.storage.local.get('shareRules'));
  assert.deepEqual(afterJoin.shareRules.find((rule) => rule.fingerprint === newGroup.fingerprint).targets, buildOrigins);
  assert.equal(afterJoin.shareRules.length, afterNewGroup.shareRules.length);
  assert.equal([...buildHits.values()].reduce((sum, count) => sum + count, 0), groupRequestsBefore);
  console.log('group creation: ID generated locally; existing dropdown group reused without any site requests');
  const buildPages = [await context.newPage()];
  await buildPages[0].goto(buildOrigins[0], { waitUntil: 'load' });
  await update();
  const hitsBeforeJoiningSite = buildHits.get(`/js/a.${BUILD}.js`);
  buildPages.push(await context.newPage());
  await buildPages[1].goto(buildOrigins[1], { waitUntil: 'load' });
  await buildPages[1].waitForFunction(() => window.loaded === 2);
  assert.equal(buildHits.get(`/js/a.${BUILD}.js`), hitsBeforeJoiningSite, 'a generated group must serve shared cached files');
  const groupState = await manager.evaluate(() => chrome.storage.local.get(null));
  assert.equal(groupState[`shareGroup:${buildOrigins[1]}`], newGroup.fingerprint);
  assert.equal(groupState[`shareFingerprint:${buildOrigins[1]}`], BUILD);
  console.log('generated group sharing: files served from cache; group ID kept separate from real build hash');
  const ruleCount = async () => (await manager.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())).length;
  assert.equal(await ruleCount(), 8);
  const fileCount = (await fs.readdir(path.join(extension, 'cache'))).length;
  const groupDiskFiles = await manager.evaluate((origins) => chrome.storage.local.get(null).then((state) =>
    [...new Set(Object.entries(state).filter(([key]) => origins.some((origin) => key.startsWith(`map:${origin}/`))).map(([, file]) => file))]), buildOrigins);
  const buildRow = manager.locator('.site').filter({ has: manager.getByText(buildOrigins[0], { exact: true }) });
  const plainRow = manager.locator('.site').filter({ has: manager.getByText(origin, { exact: true }) });
  assert.equal(await plainRow.locator('.site-clear').count(), 1, 'a site without a fingerprint can still be cleared');
  await buildRow.locator('.site-clear').click();
  const confirmBar = buildRow.locator('.clear-confirm');
  await confirmBar.waitFor();
  const confirmText = await confirmBar.innerText();
  for (const item of buildOrigins) assert.ok(confirmText.includes(item), confirmText);
  assert.match(confirmText, /4 个文件/);
  await confirmBar.getByRole('button', { name: '取消' }).click();
  await confirmBar.waitFor({ state: 'detached' });
  assert.equal(await ruleCount(), 8, 'cancel must not clear anything');
  await buildRow.locator('.site-clear').click();
  await confirmBar.getByRole('button', { name: '确认清空' }).click();
  await manager.waitForFunction(() => document.getElementById('status').textContent.startsWith('已清空') && !document.getElementById('update').disabled);
  assert.equal(await ruleCount(), 4, 'the other site keeps its rules');
  assert.equal((await fs.readdir(path.join(extension, 'cache'))).length, fileCount - groupDiskFiles.length, 'cleared files are removed from disk');
  const clearedState = await manager.evaluate(() => window.__cacheTest.getState());
  assert.equal(clearedState.sites.find((item) => item.origin === origin).cached, 4);
  for (const item of buildOrigins) {
    const cleared = clearedState.sites.find((site) => site.origin === item);
    assert.deepEqual([cleared.cached, cleared.pending.length], [0, 0]);
  }
  const hitsBefore = buildHits.get(`/js/a.${BUILD}.js`);
  await buildPages[0].reload({ waitUntil: 'load' });
  assert.equal(buildHits.get(`/js/a.${BUILD}.js`), hitsBefore + 1, 'cleared files load from the server again');
  console.log('clear by fingerprint: both sites cleared, other site untouched, cancel keeps everything');
  if (realTarget) {
    const target = await context.newPage();
    await target.goto(realTarget, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await target.waitForFunction(() => performance.getEntriesByType('resource').some((item) => /\/next\/js\//.test(item.name)), { timeout: 20000 });
    await manager.evaluate(() => window.__cacheTest.scanOpenPages());
    const realState = await manager.evaluate(() => window.__cacheTest.getState());
    const site = realState.sites.find((item) => item.origin === new URL(realTarget).origin);
    assert.ok(site.pending.some((url) => /\/next\/js\//.test(url)));
    console.log('real HTTP target:', JSON.stringify({ origin: site.origin, pending: site.pending.length, sample: site.pending.slice(0, 3) }));
  }
  assert.deepEqual(errors, []);
  console.log('browser smoke passed');
} finally {
  await context?.close();
  await new Promise((resolve) => server.close(resolve));
  await Promise.all(buildServers.map((item) => new Promise((resolve) => item.close(resolve))));
  await fs.rm(temp, { recursive: true, force: true });
}
