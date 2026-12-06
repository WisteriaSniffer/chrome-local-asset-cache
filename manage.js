import { DEFAULT_ORIGINS, RESOURCE_TYPES, EXTENSIONS, getOrigins, getState, clearRules, removeKeys, removeRulesFor,
  initializeCachePolicy, registerOrigins, assetUrl, withStateLock, withOperationLock, resetSiteState } from './common.js';
import { parse } from './vendor/acorn.mjs';

const CONCURRENCY = 3; // 所有站点合计最多同时处理的文件数
const STALL_MS = 20000; // 这一路连续这么久没收到数据就放弃，慢但还在传的不会被打断
const HEDGE_MS = 3000; // 所有路都这么久没进展，就再开一路
const RETRY_DELAY_MS = 2000; // 一路失败后，隔这么久才能再试
const MAX_ATTEMPTS = 40; // 每个文件的总尝试次数

// 同一页面的请求共用一条 HTTP/2 连接，它卡死时再多请求也会一起卡住。
// 尝试不同请求上下文及凭据模式，具体连接复用由 Chrome 和代理决定。
// 第一路和页面自身的请求完全一致，它被拒绝才算真的被拒绝；其他路被拒绝只是这一路不可用。
const ROUTES = [
  { inPage: true, credentials: 'include' },
  { inPage: true, credentials: 'omit' },
  { inPage: false, credentials: 'include' },
  { inPage: false, credentials: 'omit' },
];
const CACHE_FILE = /^[0-9a-f]{24}\.[a-z0-9]+$/;

const $ = (id) => document.getElementById(id);
const hexOf = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// ---- 记住用户选的文件夹 ----
function kv(mode, operation) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('tdp-cache', 1); // 不改名：里面存着用户授权过的文件夹
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      try {
        const tx = open.result.transaction('kv', mode);
        const request = operation(tx.objectStore('kv'));
        tx.oncomplete = () => { open.result.close(); resolve(request.result); };
        tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
      } catch (e) {
        open.result.close();
        reject(e);
      }
    };
  });
}

async function getCacheDir() {
  const saved = await kv('readonly', (s) => s.get('dir')).catch(() => null);
  if (saved && (await saved.requestPermission({ mode: 'readwrite' })) === 'granted') {
    if (await assertIsCacheDir(saved).then(() => true, () => false)) return saved;
  }
  const dir = await showDirectoryPicker({ mode: 'readwrite' });
  await assertIsCacheDir(dir);
  // 校验通过才记住，否则选错一次就会一直用错的文件夹。存不下只是下次再选一次。
  await kv('readwrite', (s) => s.put(dir, 'dir')).catch(() => {});
  return dir;
}

async function writeFile(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

// 规则一旦指向不存在的文件，页面会加载失败且不会回退到网络，所以必须确认选对了文件夹。
async function assertIsCacheDir(dir) {
  const token = crypto.randomUUID();
  const probe = `probe-${token}.txt`;
  await writeFile(dir, probe, token);
  try {
    const res = await fetch(chrome.runtime.getURL(`cache/${probe}`), { cache: 'no-store' });
    if ((await res.text()) !== token) throw new Error('mismatch');
  } catch {
    throw new Error('选错文件夹了：请选择插件目录下的 cache 文件夹。');
  } finally {
    await dir.removeEntry(probe).catch(() => {});
  }
}

function runInPage(tabId, func, ...args) {
  // injectImmediately：页面卡在加载中也能执行，否则要等到 document_idle。
  return chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func, args });
}

// 网址匹配不代表能用：标签页可能显示的是网络错误页，所以逐个试。
async function findSiteTab(origin) {
  const tabs = (await chrome.tabs.query({ url: `${origin}/*` })).filter((tab) => {
    try { return new URL(tab.url).origin === origin; } catch { return false; }
  });
  if (!tabs.length) throw new Error('没有打开这个站点的标签页');
  let reason = '';
  for (const tab of tabs) {
    try {
      await runInPage(tab.id, () => true);
      return tab.id;
    } catch (e) {
      reason = e.message;
    }
  }
  throw new Error(`标签页不可用，请刷新后重试（${reason}）`);
}

// ---- 下载与保存 ----
// 文件名由 URL 和内容摘要生成；只保留扩展名，Chrome 靠它判断 MIME。
async function cacheFileName(url, contentHash = '') {
  const extension = new URL(url).pathname.split('.').pop().toLowerCase();
  if (!EXTENSIONS.has(extension) || /[*^|]/.test(url)) return null;
  // 内容也参与命名：来源升级时不能覆盖仍被其他站点共享的旧文件。
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(contentHash ? `${url}\0${contentHash}` : url));
  return `${hexOf(new Uint8Array(digest)).slice(0, 24)}.${extension}`;
}

// 重定向后样式表的基准地址变成 chrome-extension://，里面的相对路径会失效。
// 改成站点绝对地址后，这些引用又会经过规则：有缓存走缓存，没有就走网络。
function absolutizeCss(css, baseUrl) {
  const decode = (text) => text.replace(/\\(?:([0-9a-f]{1,6})\s?|([^\r\n])|\r?\n)/gi, (_, hex, char) => hex ? String.fromCodePoint(Math.min(parseInt(hex, 16) || 0xfffd, 0x10ffff)) : (char || ''));
  const absolute = (ref) => {
    if (!ref || ref.startsWith('#') || /^data:/i.test(ref)) return ref;
    try { return new URL(ref, baseUrl).href; } catch { return ref; }
  };
  const quoted = (text) => `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const stringEnd = (start) => {
    const quote = css[start];
    let end = start + 1;
    for (; end < css.length; end++) {
      if (css[end] === '\\') end++;
      else if (css[end] === quote) return end;
    }
    return css.length - 1;
  };
  const stack = [];
  let result = '', importNext = false;
  for (let i = 0; i < css.length;) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      const next = end < 0 ? css.length : end + 2;
      result += css.slice(i, next); i = next; continue;
    }
    if (/^@import\b/i.test(css.slice(i, i + 8))) {
      result += css.slice(i, i + 7); i += 7; importNext = true; continue;
    }
    if (css[i] === '"' || css[i] === "'") {
      const end = stringEnd(i);
      const raw = css.slice(i + 1, end);
      const replace = importNext || /^(?:-webkit-)?image-set$/i.test(stack.at(-1) || '');
      result += replace ? quoted(absolute(decode(raw))) : css.slice(i, end + 1);
      importNext = false; i = end + 1; continue;
    }
    const func = css.slice(i).match(/^([\w-]+)\(/);
    if (func) {
      const name = func[1].toLowerCase();
      const start = i + func[0].length;
      if (name === 'url') {
        let end = start;
        for (; end < css.length; end++) {
          if (css[end] === '\\') end++;
          else if (css[end] === '"' || css[end] === "'") end = stringEnd(end);
          else if (css[end] === ')') break;
        }
        if (end >= css.length) { result += css.slice(i); break; }
        let ref = css.slice(start, end).trim();
        if ((ref.startsWith('"') && ref.endsWith('"')) || (ref.startsWith("'") && ref.endsWith("'"))) ref = ref.slice(1, -1);
        const decoded = decode(ref), resolved = absolute(decoded);
        result += resolved === decoded ? css.slice(i, end + 1) : `url(${quoted(resolved)})`;
        importNext = false; i = end + 1; continue;
      }
      stack.push(name); result += func[0]; i = start; continue;
    }
    if (css[i] === '(') stack.push('');
    if (css[i] === ')') stack.pop();
    if (css[i] === ';' || css[i] === '{') importNext = false;
    result += css[i++];
  }
  return result;
}

// 既在插件页执行，也会被序列化后注入站点页面执行，所以不能引用外部变量。
// 这里的 fetch 不属于重定向规则的资源类型，拿到的一定是服务器的版本。
async function fetchAsset(url, { id, stallMs, credentials }) {
  const controller = new AbortController();
  (self.__cacheAborts ??= {})[id] = controller;
  let timer;
  let lastReport = 0;
  const resetWatchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), stallMs);
  };
  const report = () => {
    if (Date.now() - lastReport < 500) return;
    lastReport = Date.now();
    if (self.__cacheProgress) self.__cacheProgress(id);
    else chrome.runtime.sendMessage({ type: 'downloadProgress', id }).catch(() => {});
  };
  try {
    resetWatchdog();
    // no-store：否则会排队等页面自己卡住的同一个请求（Chrome 的缓存写锁），白等约 20 秒。
    const res = await fetch(url, { credentials, cache: 'no-store', signal: controller.signal });
    if (res.status !== 200) {
      return { ok: false, error: `HTTP ${res.status}`, retry: res.status >= 500 };
    }
    // 防止把登录页或 SPA 兜底页存成 JS，那样会让站点直接打不开。
    if ((res.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
      return { ok: false, error: '服务器返回的是 HTML，不是静态资源', retry: false };
    }
    const reader = res.body.getReader();
    const chunks = [];
    for (;;) {
      resetWatchdog();
      report();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    return { ok: true, base64: bytes.toBase64() };
  } catch (e) {
    const error = e.name === 'AbortError' ? `连续 ${stallMs / 1000} 秒没有收到数据` : String(e);
    return { ok: false, error, retry: true };
  } finally {
    clearTimeout(timer);
    delete self.__cacheAborts[id];
  }
}

function abortFetch(id) {
  self.__cacheAborts?.[id]?.abort();
}

// 每一路下载的进度回调，按尝试 id 登记。
const progressHandlers = new Map();
self.__cacheProgress = (id) => progressHandlers.get(id)?.();
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'downloadProgress') self.__cacheProgress(message.id);
});

async function fetchOnRoute(tabId, route, url, id) {
  const options = { id, stallMs: STALL_MS, credentials: route.credentials };
  if (!route.inPage) return fetchAsset(url, options);
  const [frame] = await runInPage(tabId, fetchAsset, url, options);
  return frame.result;
}

const hasExtension = (url, extension) => new URL(url).pathname.toLowerCase().endsWith(extension);

// 解析器随扩展提供，无需 eval，也不依赖目标页面的 CSP。
function parseScript(code) {
  try { return parse(code, { ecmaVersion: 'latest', sourceType: 'script' }); }
  catch {
    try { return parse(code, { ecmaVersion: 'latest', sourceType: 'module' }); }
    catch (error) { throw new Error(`JS 语法校验失败：${error.message}`); }
  }
}

function rewriteModule(code, ast, url) {
  const patches = [];
  const stack = [ast];
  while (stack.length) {
    const node = stack.pop();
    const ref = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type) ? node.source : null;
    if (ref?.type === 'Literal' && typeof ref.value === 'string' && /^[./]/.test(ref.value)) {
      patches.push([ref.start, ref.end, JSON.stringify(new URL(ref.value, url).href)]);
    } else if (node.type === 'ImportExpression' && ref?.type !== 'Literal') {
      throw new Error('模块使用动态导入表达式，暂时保留网络加载');
    }
    if (node.type === 'MemberExpression' && node.object?.type === 'MetaProperty' && node.object.meta.name === 'import' &&
        ((!node.computed && node.property.name === 'url') || (node.computed && node.property.value === 'url'))) {
      patches.push([node.start, node.end, JSON.stringify(url)]);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const child of value) if (child?.type) stack.push(child); }
      else if (value?.type) stack.push(value);
    }
  }
  for (const [start, end, value] of patches.sort((a, b) => b[0] - a[0])) code = code.slice(0, start) + value + code.slice(end);
  return { code, rebased: patches.length > 0 };
}

function prepareData(url, bytes) {
  if (!bytes.length) throw new Error('资源为空，未启用缓存');
  const extension = new URL(url).pathname.split('.').pop().toLowerCase();
  if (!['js', 'mjs', 'css'].includes(extension)) return { bytes, rebased: false };
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/^\s*<(?:!doctype|html|head|body)\b/i.test(text)) throw new Error('返回的是 HTML，未启用缓存');
  if (extension === 'css') return { bytes: new TextEncoder().encode(absolutizeCss(text, url)), rebased: true };
  const result = rewriteModule(text, parseScript(text), url);
  return { bytes: result.rebased ? new TextEncoder().encode(result.code) : bytes, rebased: result.rebased };
}

function looksGarbled(text) {
  const garbled = text.match(/[åæèéäç][\u0080-\u02ff\u2010-\u2122]/g) ?? [];
  return garbled.length > 20 && !/[\u4e00-\u9fff]/.test(text);
}

async function readCachedBytes(file) {
  try {
    const res = await fetch(chrome.runtime.getURL(`cache/${file}`), { cache: 'no-store' });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch { return null; }
}
const digestOf = async (bytes) => hexOf(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));

// 所有类型都检查缺失及内容摘要；旧 JS 首次补做语法检查，共享文件只检查一次。
async function removeBrokenFiles() {
  const { map } = await getState();
  const all = await chrome.storage.local.get(null);
  const verdicts = new Map();
  const metadata = {};
  for (const [url, file] of Object.entries(map)) {
    if (verdicts.has(file)) continue;
    const bytes = await readCachedBytes(file);
    let good = Boolean(bytes?.length);
    if (good) {
      const hash = await digestOf(bytes);
      const old = all[`fileMeta:${file}`];
      if (old) good = old.sha256 === hash && old.size === bytes.length;
      else {
        try {
          if (/\.m?js$/i.test(file)) parseScript(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          metadata[`fileMeta:${file}`] = { sha256: hash, size: bytes.length, rebased: file.endsWith('.css') };
        } catch { good = false; }
      }
    }
    verdicts.set(file, good);
  }
  return withStateLock(async () => {
    const now = await chrome.storage.local.get(null);
    const broken = Object.keys(map).filter((url) => !verdicts.get(map[url]) && now[`map:${url}`] === map[url]);
    await removeRulesFor(broken);
    await chrome.storage.local.remove(broken.flatMap((url) => [`map:${url}`, `shared:${url}`]));
    await chrome.storage.local.set({ ...metadata, ...Object.fromEntries(broken.map((url) => [`seen:${url}`, 1])) });
    return broken.length;
  });
}

const baseName = (url) => new URL(url).pathname.split('/').pop();
async function readImported(dir, url) {
  try {
    // 不能把已有缓存误认作手动导入文件，否则接管后会删除仍在使用的文件。
    if (CACHE_FILE.test(baseName(url))) return null;
    const saved = await (await dir.getFileHandle(baseName(url))).getFile();
    const bytes = new Uint8Array(await saved.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    if (/^\s*<(?:!doctype|html)\b/i.test(text)) return null;
    if (/\.m?js(?:[?#]|$)/i.test(url) && looksGarbled(text)) return null;
    prepareData(url, bytes);
    return bytes;
  } catch { return null; }
}

// 扫描页面，补录启用插件之前或从浏览器内存缓存加载的资源。
function inspectPageAssets() {
  const resources = performance.getEntriesByType('resource')
    .filter((item) => ['script', 'css', 'link', 'font', 'other'].includes(item.initiatorType)).map((item) => item.name);
  for (const node of document.querySelectorAll('script[src], link[rel~="stylesheet"][href]')) {
    resources.push(node.src || node.href);
  }
  return { url: location.href, resources };
}

async function scanOpenPages() {
  const origins = await getOrigins();
  const all = await chrome.storage.local.get(null);
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    let origin;
    try { origin = new URL(tab.url).origin; } catch { continue; }
    if (!origins.includes(origin) || all[`siteOff:${origin}`]) continue;
    try {
      const [frame] = await runInPage(tab.id, inspectPageAssets);
      const urls = [...new Set(frame.result.resources.map((url) => assetUrl(url, origin)).filter(Boolean))];
      await withStateLock(async () => {
        const state = await chrome.storage.local.get(['siteOrigins', `siteOff:${origin}`]);
        if (state.siteOrigins?.includes(origin) && !state[`siteOff:${origin}`]) {
          await chrome.storage.local.set(Object.fromEntries(urls.map((url) => [`seen:${url}`, 1])));
        }
      });
    } catch { /* 错误页及正在跳转的标签页，等下次刷新再记录 */ }
  }
}

// 多路竞速：先走一路，没进展就加一路，谁先下完用谁，其余取消。
// 有数据在传时不加路，避免同一个文件下载多份，抢占本来就紧张的带宽。
function download(tabId, url, progress) {
  return new Promise((resolve, reject) => {
    const routes = ROUTES.map((route) => ({ ...route, id: null, retryAt: 0, refused: false }));
    let lastActive = 0;
    let tries = 0;
    let lastError = '未知错误';

    const cancel = (route) => {
      if (!route.id) return;
      const { id } = route;
      route.id = null;
      progressHandlers.delete(id);
      if (route.inPage) runInPage(tabId, abortFetch, id).catch(() => {});
      else abortFetch(id);
    };

    const finish = (settle, value) => {
      clearInterval(timer);
      routes.forEach(cancel);
      settle(value);
    };

    const launch = (route) => {
      const id = crypto.randomUUID();
      route.id = id;
      tries++;
      progress.tries++;
      showProgress(progress);
      lastActive = Date.now();
      progressHandlers.set(id, () => { lastActive = Date.now(); });
      fetchOnRoute(tabId, route, url, id)
        .catch((e) => ({ ok: false, retry: true, error: e.message }))
        .then((result) => {
          if (route.id !== id) return; // 已经被取消
          route.id = null;
          progressHandlers.delete(id);
          if (result?.ok) {
            finish(resolve, Uint8Array.fromBase64(result.base64));
            return;
          }
          lastError = result?.error ?? lastError;
          if (result?.retry) {
            route.retryAt = Date.now() + RETRY_DELAY_MS;
            return;
          }
          route.refused = true;
          if (route === routes[0]) finish(reject, new Error(lastError));
        });
    };

    const tick = () => {
      if (progress.stopped) {
        finish(reject, new Error('已手动停止'));
        return;
      }
      const busy = routes.some((route) => route.id);
      const exhausted = tries >= MAX_ATTEMPTS;
      if (exhausted && !busy) {
        finish(reject, new Error(`尝试 ${tries} 次仍未成功（${lastError}）`));
        return;
      }
      if (exhausted || (busy && Date.now() - lastActive < HEDGE_MS)) return;
      const next = routes.find((route) => !route.id && !route.refused && route.retryAt <= Date.now());
      if (next) launch(next);
    };

    const timer = setInterval(tick, 200);
    tick();
  });
}

// 每存好一个文件就立刻生效，VPN 中途断开时已完成的部分不会丢。
async function addRule(url, file, snapshot, metadata, shared = null) {
  if (!assetUrl(url)) throw new Error('只缓存 JS、CSS 和字体，图片保持站点原有加载方式');
  return withStateLock(async () => {
    const { origin } = new URL(url);
    const all = await chrome.storage.local.get(null);
    if (!all.siteOrigins?.includes(origin) || all[`siteOff:${origin}`] ||
        !(await chrome.permissions.contains({ origins: [`${origin}/*`] })) ||
        (all[`epoch:${origin}`] ?? 0) !== snapshot.epoch) {
      throw new Error('站点已升级或停用，已放弃本次缓存，请刷新后重试');
    }
    if (shared && ((all[`epoch:${shared.sourceOrigin}`] ?? 0) !== shared.sourceEpoch || all[`map:${shared.sourceUrl}`] !== shared.sourceFile)) {
      throw new Error('共享来源已失效，未应用缓存');
    }
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const existing = rules.filter((rule) => rule.condition.urlFilter === `|${url}|`);
    if (all[`map:${url}`] && existing.length) return false;
    if (rules.length - existing.length >= (chrome.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES ?? 5000)) {
      throw new Error('缓存规则已达 Chrome 上限，请清理不再使用的站点');
    }
    const id = 1 + Math.max(0, ...rules.map((rule) => rule.id));
    const rule = {
      id, priority: 1,
      action: { type: 'redirect', redirect: { extensionPath: `/cache/${file}` } },
      condition: { urlFilter: `|${url}|`, isUrlFilterCaseSensitive: true, resourceTypes: RESOURCE_TYPES },
    };
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules: [rule] });
    try {
      const expectedBuild = shared?.generated ? shared.buildFingerprint : shared?.fingerprint;
      await chrome.storage.local.set({
        [`map:${url}`]: file, [`fileMeta:${file}`]: metadata, [`stale:${origin}`]: false,
        ...(shared && {
          [`shared:${url}`]: { fingerprint: shared.fingerprint, source: shared.sourceOrigin, ...(shared.generated && { generated: true }) },
          [`shareGroup:${origin}`]: shared.fingerprint,
          ...(expectedBuild && { [`shareFingerprint:${origin}`]: expectedBuild }),
        }),
      });
      if (shared && !expectedBuild) await chrome.storage.local.remove(`shareFingerprint:${origin}`);
      if (!shared) await chrome.storage.local.remove(`shared:${url}`);
    } catch (error) {
      await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [id], addRules: existing });
      throw error;
    }
    return true;
  });
}

async function pool(items, size, worker) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) await worker(queue.shift());
  }));
}

async function pruneOldFiles(dir) {
  const { map } = await getState();
  const keep = new Set(Object.values(map));
  const removed = [];
  for await (const entry of dir.values()) {
    if (entry.kind === 'file' && CACHE_FILE.test(entry.name) && !keep.has(entry.name)) {
      await dir.removeEntry(entry.name);
      removed.push(`fileMeta:${entry.name}`);
    }
  }
  if (removed.length) await chrome.storage.local.remove(removed);
}

// ---- 操作 ----
let current = null; // 正在进行的更新，停止按钮用

async function update() {
  // 文件夹选择需要点击手势，不能等长时间扫描和校验之后再弹框。
  const dir = await getCacheDir();
  $('status').textContent = '正在扫描已打开页面的静态资源…';
  await scanOpenPages();
  const { shareRules = [] } = await chrome.storage.local.get('shareRules');
  let state = await getState();
  if (!Object.keys(state.map).length && !shareRules.length && !state.sites.some((site) => site.enabled && site.pending.length)) {
    $('status').textContent = '还没有发现静态资源。请打开并登录要缓存的站点，进入常用页面后再点更新；HTTP 的 :80 可以省略。';
    return;
  }
  const progress = { importable: () => false, done: 0, saved: 0, imported: 0, total: 0, tries: 0, stopped: false, failed: [] };
  current = progress;
  $('stop').disabled = false;
  $('status').textContent = '正在检查已缓存文件…';
  const repaired = await removeBrokenFiles();
  let synced = progress.stopped ? 0 : await applyShareRules(dir);
  state = await getState();
  const todo = state.sites.filter((site) => site.enabled && site.pending.length);
  const names = new Map();
  for (const url of todo.flatMap((site) => site.pending)) names.set(baseName(url), (names.get(baseName(url)) ?? 0) + 1);
  progress.importable = (url) => names.get(baseName(url)) === 1;
  progress.total = todo.reduce((count, site) => count + site.pending.length, 0);
  const jobs = [];
  await pool(todo, CONCURRENCY, async (site) => {
    if (progress.stopped) return;
    try {
      const tabId = await findSiteTab(site.origin);
      jobs.push(...site.pending.map((url) => ({ url, tabId, snapshot: { epoch: site.epoch } })));
    } catch (error) {
      progress.failed.push(`${site.origin}：已跳过，${error.message}`);
      progress.done += site.pending.length;
    }
  });
  await pool(jobs, CONCURRENCY, ({ url, tabId, snapshot }) => captureFile(dir, tabId, url, progress, snapshot));
  if (!progress.stopped) synced += await applyShareRules(dir);
  await pruneOldFiles(dir);
  await refreshBadge();
  const note = repaired ? `移除 ${repaired} 个损坏或缺失的缓存。` : '';
  $('status').textContent = `${progress.stopped ? '已停止' : '完成'}：${note}成功 ${progress.saved}（手动导入 ${progress.imported}），失败或跳过 ${progress.failed.length}。同步共享 ${synced} 个文件。未缓存的文件继续走网络。`;
  showFailures(progress.failed);
}

async function refreshBadge() {
  await chrome.action.setBadgeText({ text: (await getState()).sites.some((site) => site.enabled && site.stale) ? '!' : '' });
}

function showProgress(progress) {
  $('status').textContent = `处理中 ${progress.done}/${progress.total}，已尝试 ${progress.tries} 次，失败 ${progress.failed.length}`;
  $('progress').hidden = false;
  $('bar').style.width = `${progress.total ? (progress.done / progress.total) * 100 : 0}%`;
}

async function captureFile(dir, tabId, url, progress, snapshot) {
  if (progress.stopped) return;
  try {
    if (!assetUrl(url)) throw new Error('不支持的文件类型');
    const imported = progress.importable(url) ? await readImported(dir, url) : null;
    const prepared = prepareData(url, imported || await download(tabId, url, progress));
    if (progress.stopped) return;
    const metadata = { sha256: await digestOf(prepared.bytes), size: prepared.bytes.length, rebased: prepared.rebased };
    const file = await cacheFileName(url, metadata.sha256);
    await writeFile(dir, file, prepared.bytes);
    const written = await readCachedBytes(file);
    if (!written || await digestOf(written) !== metadata.sha256) throw new Error('写入文件校验失败，未启用缓存');
    if (progress.stopped) return;
    if (await addRule(url, file, snapshot, metadata)) {
      if (imported) {
        await dir.removeEntry(baseName(url)).catch(() => {});
        progress.imported++;
      }
      progress.saved++;
    }
  } catch (error) {
    progress.failed.push(`${url}：${error.message}`);
  }
  progress.done++;
  showProgress(progress);
}

async function clearCache() {
  const dir = await getCacheDir();
  const origins = await getOrigins();
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.set(Object.fromEntries(origins.map((origin) => [`epoch:${origin}`, (all[`epoch:${origin}`] ?? 0) + 1])));
    await clearRules();
    await removeKeys('map:', 'shared:', 'shareFingerprint:', 'shareGroup:', 'stale:', 'fileMeta:');
  });
  await pruneOldFiles(dir);
  await refreshBadge();
  $('status').textContent = '已清空规则和磁盘缓存，资源恢复走网络。共享规则保留，下次更新时重新应用。';
}

// 按站点显示的指纹算，不按文件名：分包文件各有各的哈希，文件名里不一定有这个指纹。
// 共用指纹的站点一起清，只清一个的话，下次更新会从另一个站点把旧文件同步回来。没有指纹的站点只清自己。
const buildScope = (site, sites) => site.groupFingerprint
  ? sites.filter((item) => item.groupFingerprint === site.groupFingerprint)
  : site.fingerprint ? sites.filter((item) => !item.groupFingerprint && item.fingerprint === site.fingerprint) : [site];
const buildFiles = (scope) => scope.reduce((sum, item) => sum + item.cached + item.pending.length, 0);

// 待缓存记录也清掉：升级后旧文件可能已经下线，留着只会一直下载失败。
async function clearBuild(site) {
  const dir = await getCacheDir();
  const scope = await withStateLock(async () => {
    const targets = buildScope(site, (await getState()).sites);
    if (!targets.length) throw new Error('指纹已变化，请重新操作');
    for (const { origin } of targets) await resetSiteState(origin);
    await chrome.storage.local.remove(targets.map(({ origin }) => `stale:${origin}`));
    return targets;
  });
  await pruneOldFiles(dir);
  await refreshBadge();
  $('status').textContent = `已清空 ${scope.map((item) => siteLabel(item.origin)).join('、')} 的 ${buildFiles(scope)} 个文件，资源恢复走网络。打开站点后点“更新缓存”重新缓存。`;
}

// ---- 共享规则：一个指纹 + 一组站点，保存后长期生效 ----
const rebase = (url, from, to) => `${to}${url.slice(from.length)}`;
const siteLabel = (origin) => origin; // 协议明确显示，端口使用 URL 规范化后的值。
let ruleEdit = null;
function shareSource(sites, origin, fingerprint, targets = null) {
  const target = sites.find((site) => site.origin === origin);
  const observed = target?.observedFingerprint || target?.fingerprint;
  const matches = (site) => Boolean(observed && site.fingerprint === observed);
  return sites.filter((site) => site.origin !== origin && !site.stale && site.cached &&
      (targets ? targets.includes(site.origin) : site.fingerprint === fingerprint))
    .sort((a, b) => (targets ? Number(matches(b)) - Number(matches(a)) : 0) || b.cached - a.cached)[0];
}

function incompatibleShare(rule, source, target) {
  const expected = rule.generated ? source?.fingerprint : rule.fingerprint;
  const observed = target.observedFingerprint || target.fingerprint;
  return Boolean((expected && observed && expected !== observed) ||
    (target.shareBlocked === rule.fingerprint && (!expected || target.observedFingerprint !== expected)));
}

async function shareTo(dir, source, target, map, fingerprint, generated = false) {
  let shared = 0;
  const all = await chrome.storage.local.get(null);
  for (const url of source.files) {
    if (current?.stopped) break;
    const targetUrl = rebase(url, source.origin, target.origin);
    if (!assetUrl(url) || !assetUrl(targetUrl)) continue;
    if (targetUrl in map) continue;
    let file = map[url];
    let metadata = all[`fileMeta:${file}`];
    if (!metadata) continue; // 必须先完成本地文件校验
    if (metadata.rebased || file.endsWith('.css')) {
      const bytes = await readCachedBytes(file);
      if (!bytes) continue;
      const data = new TextEncoder().encode(new TextDecoder().decode(bytes).replaceAll(`${source.origin}/`, `${target.origin}/`));
      metadata = { sha256: await digestOf(data), size: data.length, rebased: true };
      file = await cacheFileName(targetUrl, metadata.sha256);
      await writeFile(dir, file, data);
      const written = await readCachedBytes(file);
      if (!written || await digestOf(written) !== metadata.sha256) throw new Error('共享副本写入校验失败');
    }
    const snapshot = { epoch: target.epoch };
    const provenance = { fingerprint, sourceOrigin: source.origin, sourceEpoch: source.epoch, sourceUrl: url, sourceFile: map[url],
      ...(generated && { generated: true, buildFingerprint: source.fingerprint || null }) };
    if (await addRule(targetUrl, file, snapshot, metadata, provenance)) {
      map[targetUrl] = file;
      shared++;
    }
  }
  return shared;
}

async function applyShareRules(dir) {
  const { shareRules = [] } = await chrome.storage.local.get('shareRules');
  let shared = 0;
  for (const rule of shareRules) {
    for (const origin of rule.targets) {
      if (current?.stopped) return shared;
      const { map, sites } = await getState();
      const target = sites.find((site) => site.origin === origin);
      const source = shareSource(sites, origin, rule.fingerprint, rule.generated ? rule.targets : null);
      if (!target?.enabled || !source || incompatibleShare(rule, source, target)) continue;
      shared += await shareTo(dir, source, target, map, rule.fingerprint, rule.generated);
    }
  }
  return shared;
}

function parseOrigin(text) {
  if (text.includes('*')) throw new Error(); // URL 解析器会把 * 转成 %2A，必须看原始输入
  const url = new URL(text.includes('://') ? text : `https://${text}`);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error();
  return url.origin;
}

function parseRule() {
  const selected = $('rule-fingerprint').value.trim().toLowerCase();
  if (ruleEdit && !selected) throw new Error('这条分组已不存在，请取消编辑后重新选择');
  const fingerprint = selected || crypto.randomUUID().replaceAll('-', '');
  if (!/^[0-9a-f]{12,}$/.test(fingerprint)) throw new Error('指纹格式不对，应该是一串十六进制，比如 9ad31e451eb3dc38。');
  const entries = $('rule-targets').value.split(/[\s,，;；]+/).filter(Boolean);
  if (!entries.length) throw new Error('请至少填写一个站点。');
  const targets = entries.map((entry) => {
    try {
      return parseOrigin(entry);
    } catch {
      throw new Error(`地址不对：${entry}`);
    }
  });
  return { fingerprint, targets: [...new Set(targets)], note: $('rule-note').value.trim(),
    ...(!selected && { generated: true, newGroup: true }) };
}

// 协议、地址、端口分开填，也接受直接粘贴完整地址。
function parseSite() {
  const host = $('site-host').value.trim();
  const port = $('site-port').value.trim();
  if (!host) throw new Error('请填写 IP 或域名。');
  if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    throw new Error('端口应该是 1 到 65535 之间的数字。');
  }
  try {
    const protocol = document.querySelector('input[name="site-protocol"]:checked').value;
    const text = host.includes('://') ? host : `${protocol}://${host}`;
    parseOrigin(text);
    const url = new URL(text);
    if (port) url.port = port;
    return url.origin;
  } catch {
    throw new Error(`地址不对：${host}`);
  }
}

async function addSite(origin) {
  await registerOrigins([origin]);
  await scanOpenPages();
  $('site-host').value = '';
  $('site-port').value = '';
  $('status').textContent = `已添加 ${siteLabel(origin)}。打开并刷新这个站点，然后点“更新缓存”。`;
}

// 默认站点写在 manifest 里，无法撤销权限，只能关闭。
async function removeSite(origin) {
  const origins = await getOrigins();
  const sameHostRemains = origins.some((other) => other !== origin && new URL(other).protocol === new URL(origin).protocol && new URL(other).hostname === new URL(origin).hostname);
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    await chrome.storage.local.set({ siteOrigins: all.siteOrigins.filter((item) => item !== origin), [`epoch:${origin}`]: (all[`epoch:${origin}`] ?? 0) + 1 });
    await clearRules(origin);
    await removeKeys(`map:${origin}/`, `seen:${origin}/`, `shared:${origin}/`);
    await chrome.storage.local.remove(['stale', 'shareFingerprint', 'shareGroup', 'siteOff', 'shareBlocked'].map((key) => `${key}:${origin}`));
    const kept = (all.shareRules || []).map((rule) => ({ ...rule, targets: rule.targets.filter((target) => target !== origin) })).filter((rule) => rule.targets.length);
    await chrome.storage.local.set({ shareRules: kept });
  });
  // Chrome 的旧版本可能按整个主机撤权，不能影响同主机的其他端口。
  if (!sameHostRemains) await chrome.permissions.remove({ origins: [`${origin}/*`] });
  await refreshBadge();
  $('status').textContent = `已移除 ${siteLabel(origin)}，它的缓存已停用。`;
}

async function setSiteEnabled(origin, enabled) {
  if (!enabled) {
    await withStateLock(async () => {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.set({ [`siteOff:${origin}`]: true, [`epoch:${origin}`]: (all[`epoch:${origin}`] ?? 0) + 1 });
      await clearRules(origin);
    });
    await refreshBadge();
    $('status').textContent = `已关闭 ${siteLabel(origin)}，请求恢复走网络，文件保留。`;
    return;
  }
  await removeBrokenFiles();
  const { map, sites } = await getState();
  const site = sites.find((item) => item.origin === origin);
  const urls = Object.keys(map).filter((url) => url.startsWith(`${origin}/`));
  await chrome.storage.local.remove(`siteOff:${origin}`);
  const all = await chrome.storage.local.get(null);
  for (const url of urls) await addRule(url, map[url], { epoch: site.epoch }, all[`fileMeta:${map[url]}`],
    all[`shared:${url}`] ? { fingerprint: all[`shared:${url}`].fingerprint || all[`shareFingerprint:${origin}`], sourceOrigin: origin, sourceEpoch: site.epoch, sourceUrl: url, sourceFile: map[url],
      ...(all[`shared:${url}`].generated && { generated: true, buildFingerprint: all[`shareFingerprint:${origin}`] || null }) } : null);
  await refreshBadge();
  $('status').textContent = `已打开 ${siteLabel(origin)}，恢复使用 ${urls.length} 个缓存文件。`;
}

// 必须持有 cache-state 锁。只撤销所选目标中属于这条规则的文件。
async function removeSharedTargetsState(fingerprint, targets, all) {
  const selected = new Set(targets);
  const urls = Object.entries(all).filter(([key, value]) => {
    if (!key.startsWith('shared:')) return false;
    const origin = new URL(key.slice(7)).origin;
    return selected.has(origin) && (value?.fingerprint || all[`shareFingerprint:${origin}`]) === fingerprint;
  }).map(([key]) => key.slice(7));
  await removeRulesFor(urls);
  await chrome.storage.local.remove(urls.flatMap((url) => [`shared:${url}`, `map:${url}`]));
  for (const origin of selected) {
    if ((all[`shareGroup:${origin}`] || all[`shareFingerprint:${origin}`]) === fingerprint) {
      await chrome.storage.local.remove([`shareFingerprint:${origin}`, `shareGroup:${origin}`]);
    }
  }
  if (selected.size) await chrome.storage.local.set(Object.fromEntries([...selected].map((origin) => [`epoch:${origin}`, (all[`epoch:${origin}`] ?? 0) + 1])));
}

const sameTargets = (a, b) => a.length === b.length && a.every((origin) => b.includes(origin));

async function storeShareRule(rule, original = null) {
  return withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    const shareRules = all.shareRules || [];
    const index = shareRules.findIndex((item) => item.fingerprint === rule.fingerprint);
    if (rule.newGroup && index >= 0) throw new Error('分组标识冲突，请重新保存以生成新标识');
    const generated = index >= 0 ? Boolean(shareRules[index].generated) : Boolean(rule.generated);
    const fingerprintNames = all.fingerprintNames || {};
    if (original && (original.fingerprint !== rule.fingerprint || index < 0 || !sameTargets(shareRules[index].targets, original.targets))) {
      throw new Error('这条规则已在其他管理页修改或删除，请取消编辑后重新打开');
    }
    const targets = [...new Set(rule.targets.map(parseOrigin))];
    if (!targets.length) throw new Error('请至少填写一个站点');
    const conflict = shareRules.find((item) => item.fingerprint !== rule.fingerprint &&
      (generated || item.generated) && item.targets.some((origin) => targets.includes(origin)));
    if (conflict) throw new Error(`目标站点已属于“${fingerprintNames[conflict.fingerprint] || conflict.fingerprint}”分组，请先在原规则中移出该站点`);
    for (const origin of targets) {
      if (!(await chrome.permissions.contains({ origins: [`${origin}/*`] }))) throw new Error(`没有获得站点访问权限：${origin}`);
    }
    const nameChanged = original ? rule.note !== original.note : Boolean(rule.note);
    if (original && nameChanged && (fingerprintNames[rule.fingerprint] || '') !== original.note) {
      throw new Error('这个指纹的备注已被修改，请取消编辑后重新打开');
    }
    const removed = original ? original.targets.filter((origin) => !targets.includes(origin)) : [];
    if (removed.length) await removeSharedTargetsState(rule.fingerprint, removed, all);
    if (index >= 0) shareRules[index] = { ...shareRules[index], targets: original ? targets : [...new Set([...shareRules[index].targets, ...targets])] };
    else shareRules.push({ fingerprint: rule.fingerprint, targets, ...(generated && { generated: true }) });
    if (nameChanged) {
      if (rule.note) fingerprintNames[rule.fingerprint] = rule.note;
      else delete fingerprintNames[rule.fingerprint];
    }
    await chrome.storage.local.set({ shareRules, fingerprintNames,
      siteOrigins: [...new Set([...(all.siteOrigins || []), ...targets])].sort() });
    return { removed: removed.length, rule: shareRules.find((item) => item.fingerprint === rule.fingerprint) };
  });
}

function resetRuleForm() {
  ruleEdit = null;
  $('rule-form-title').textContent = '新增共享规则';
  $('rule-fingerprint').value = '';
  $('rule-fingerprint').disabled = false;
  $('rule-targets').value = $('rule-note').value = '';
  $('rule-save').textContent = '保存规则';
  $('rule-cancel').hidden = $('rule-editing').hidden = true;
}

function startRuleEditing(rule, names) {
  if (busy) return;
  ruleEdit = { fingerprint: rule.fingerprint, targets: [...rule.targets], note: names[rule.fingerprint] || '' };
  $('rule-form-title').textContent = '编辑共享规则';
  $('rule-fingerprint').value = rule.fingerprint;
  $('rule-fingerprint').disabled = true;
  $('rule-targets').value = rule.targets.join('\n');
  $('rule-note').value = ruleEdit.note;
  $('rule-save').textContent = '保存修改';
  $('rule-cancel').hidden = $('rule-editing').hidden = false;
  $('rule-editing').textContent = `正在编辑 ${ruleEdit.note || rule.fingerprint}：保存后替换这组目标地址，移出站点仅撤销它的共享缓存。`;
  $('rule-targets').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('rule-targets').focus({ preventScroll: true });
  scheduleRender();
}

async function saveRule(rule, original = null) {
  const result = await storeShareRule(rule, original);
  rule = result.rule;
  resetRuleForm();
  const saved = original ? '修改已保存' : '规则已保存';
  const removedNote = result.removed ? '已撤销移出站点的共享缓存。' : '';
  $('status').textContent = `${saved}。${removedNote}`;
  const { map, sites } = await getState();
  const needsSync = rule.targets.some((origin) => {
    const target = sites.find((site) => site.origin === origin);
    const source = shareSource(sites, origin, rule.fingerprint, rule.generated ? rule.targets : null);
    return target?.enabled && source && source.files.some((url) => !(rebase(url, source.origin, origin) in map));
  });
  if (!needsSync) return;
  try {
    const dir = await getCacheDir();
    $('status').textContent = `${saved}，正在检查和同步缓存…`;
    await removeBrokenFiles();
    const synced = await applyShareRules(dir);
    $('status').textContent = `${saved}，已同步 ${synced} 个文件。${removedNote}`;
  } catch (error) {
    $('status').textContent = error.name === 'AbortError' ? `${saved}，已取消同步，可稍后点“更新缓存”。` : `${saved}，同步未完成：${error.message}。可稍后点“更新缓存”。`;
  }
}

async function deleteRule(fingerprint) {
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    const removed = (all.shareRules || []).find((rule) => rule.fingerprint === fingerprint);
    const rest = (all.shareRules || []).filter((rule) => rule.fingerprint !== fingerprint);
    const sharedOrigins = Object.entries(all).filter(([key, value]) => key.startsWith('shared:') &&
      (value?.fingerprint || all[`shareFingerprint:${new URL(key.slice(7)).origin}`]) === fingerprint)
      .map(([key]) => new URL(key.slice(7)).origin);
    const origins = [...new Set([...(removed?.targets || []), ...sharedOrigins])];
    await removeSharedTargetsState(fingerprint, origins, all);
    await chrome.storage.local.set({ shareRules: rest });
  });
  if (ruleEdit?.fingerprint === fingerprint) resetRuleForm();
  await refreshBadge();
  $('status').textContent = '规则已删除，它提供的共享缓存已停用；站点自行下载的缓存保留。';
}

// ---- 界面 ----
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showFailures(items) {
  $('failed').replaceChildren(...items.map((text) => el('li', '', text)));
  $('failure-count').textContent = `${items.length} 个文件未完成`;
  $('failures').hidden = !items.length;
}

// ---- 指纹备注：只影响显示，规则始终按指纹匹配 ----
const PENCIL = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
let editing = false; // 编辑时暂停定时刷新，否则输入框会被重建

async function saveName(fingerprint, value) {
  await withStateLock(async () => {
    const { fingerprintNames = {} } = await chrome.storage.local.get('fingerprintNames');
    const name = value.trim();
    if (name) fingerprintNames[fingerprint] = name;
    else delete fingerprintNames[fingerprint];
    await chrome.storage.local.set({ fingerprintNames });
  });
}

function startEditing(tag, fingerprint, current) {
  editing = true;
  const input = el('input', 'fp-input');
  input.type = 'text';
  input.value = current ?? '';
  input.maxLength = 40;
  input.placeholder = '备注名，清空恢复显示指纹';
  input.setAttribute('aria-label', `指纹 ${fingerprint} 的备注`);

  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    if (save) await saveName(fingerprint, input.value);
    editing = false;
    lastView = '';
    await render();
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') finish(true);
    if (event.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  tag.replaceChildren(input);
  input.focus();
  input.select();
}

function fingerprintTag(fingerprint, names) {
  const tag = el('span', 'fp-tag');
  const name = names[fingerprint];
  if (name) {
    const label = el('span', 'fp-name', name);
    label.title = name; // 长备注会被截断，悬停看全文
    tag.append(label);
  }
  const hash = el('span', 'fp-hash mono', fingerprint);
  hash.title = fingerprint;
  tag.append(hash);
  const edit = el('button', 'fp-edit');
  edit.innerHTML = PENCIL;
  edit.title = name ? '修改备注' : '添加备注';
  edit.setAttribute('aria-label', edit.title);
  edit.addEventListener('click', (event) => {
    event.preventDefault();
    startEditing(tag, fingerprint, name);
  });
  tag.append(edit);
  return tag;
}

function renderSummary(sites, rules) {
  $('total-cached').textContent = sites.reduce((sum, site) => sum + site.cached, 0);
  $('total-pending').textContent = sites.reduce((sum, site) => sum + site.pending.length, 0);
  $('total-sites').textContent = sites.length;
  $('total-rules').textContent = rules.length;
}

let armedClear = null; // 正在确认清空的站点，放在外面，重绘时不会丢

function clearButton(site) {
  const button = el('button', 'site-clear', '清空');
  button.title = site.groupFingerprint ? '清空这个分组的缓存' : site.fingerprint ? '清空这个指纹的缓存' : '清空这个站点的缓存';
  button.disabled = busy;
  button.addEventListener('click', () => {
    armedClear = armedClear === site.origin ? null : site.origin;
    scheduleRender();
  });
  return button;
}

function clearConfirm(site, sites) {
  const scope = buildScope(site, sites);
  const bar = el('div', 'clear-confirm');
  const confirm = el('button', 'quiet-danger', '确认清空');
  confirm.disabled = busy;
  confirm.addEventListener('click', () => {
    armedClear = null;
    run(() => clearBuild(site));
  });
  const cancel = el('button', '', '取消');
  cancel.addEventListener('click', () => {
    armedClear = null;
    scheduleRender();
  });
  bar.append(el('span', '', `将清空 ${scope.map((item) => siteLabel(item.origin)).join('、')} 的 ${buildFiles(scope)} 个文件，之后需要重新下载。`), confirm, cancel);
  return bar;
}

function renderSites(sites, names) {
  $('sites').replaceChildren(...sites.map((site) => {
    const row = el('div', 'site');
    const total = site.cached + site.pending.length;
    let [label, tone] = site.stale ? ['已升级，缓存已停用', 'warn'] : site.cached ? ['已启用', 'ok'] : site.pending.length ? [`待缓存 ${site.pending.length}`, 'idle'] : ['等待访问', 'idle'];
    if (!site.enabled) [label, tone] = ['已关闭', 'idle'];
    if (!site.enabled) row.classList.add('off');

    const name = el('div', 'site-name');
    name.append(el('b', 'mono', siteLabel(site.origin)));
    const build = el('div', 'site-build');
    const displayFingerprint = site.groupFingerprint || site.fingerprint;
    build.append(displayFingerprint ? fingerprintTag(displayFingerprint, names) : el('span', 'faint', site.cached || site.pending.length ? '未识别构建指纹，可独立缓存' : '打开站点后点更新，自动扫描资源'));
    name.append(build);
    row.title = `${site.origin}（${new URL(site.origin).port || (site.origin.startsWith('https:') ? '443' : '80')} 端口）`;

    const coverage = el('div', 'coverage');
    const track = el('div', 'track');
    const fill = el('i');
    fill.style.width = `${total ? (site.cached / total) * 100 : 0}%`;
    track.append(fill);
    coverage.append(track, el('span', 'count', site.pending.length ? `${site.cached} / ${total}` : `${site.cached} 个文件`));

    const controls = el('div', 'site-controls');
    if (site.cached || site.pending.length) controls.append(clearButton(site));
    const toggle = el('label', 'switch');
    toggle.title = site.enabled ? '关闭这个站点的缓存' : '打开这个站点的缓存';
    const box = el('input');
    box.type = 'checkbox';
    box.checked = site.enabled;
    box.disabled = busy;
    box.setAttribute('aria-label', `${siteLabel(site.origin)} 的缓存开关`);
    box.addEventListener('change', () => run(() => setSiteEnabled(site.origin, box.checked)));
    toggle.append(box, el('i'));
    controls.append(toggle);
    if (!DEFAULT_ORIGINS.includes(site.origin)) {
      const remove = el('button', 'site-remove', '移除');
      remove.title = '移除站点，并收回访问权限';
      remove.disabled = busy;
      remove.addEventListener('click', () => run(() => removeSite(site.origin)));
      controls.append(remove);
    }

    row.append(name, coverage, el('span', `pill ${tone}`, label), controls);
    if (armedClear === site.origin) row.append(clearConfirm(site, sites));
    return row;
  }));
}

function targetStatus(rule, origin, map, sites) {
  const site = sites.find((s) => s.origin === origin);
  if (!site) return ['warn', '没有访问权限'];
  if (!site.enabled) return ['idle', '已关闭'];
  if (site.stale) return ['warn', '版本已变化，等待确认'];
  const source = shareSource(sites, origin, rule.fingerprint, rule.generated ? rule.targets : null);
  if (incompatibleShare(rule, source, site)) return ['warn', '实际构建不同或已暂停'];
  if (!source) return site.cached ? ['ok', '已缓存'] : ['idle', '等待缓存'];
  const missing = source.files.filter((url) => !(rebase(url, source.origin, origin) in map)).length;
  return missing ? ['idle', `待同步 ${missing}`] : ['ok', `已同步 ${source.cached}`];
}

function renderRules(rules, map, sites, names) {
  $('rules-empty').hidden = rules.length > 0;
  $('rules').replaceChildren(...rules.map((rule) => {
    const row = el('div', `rule${ruleEdit?.fingerprint === rule.fingerprint ? ' is-editing' : ''}`);
    const chips = el('div', 'chips');
    for (const origin of rule.targets) {
      const [tone, note] = targetStatus(rule, origin, map, sites);
      const chip = el('span', `chip ${tone}`);
      const address = new URL(origin);
      chip.title = `仅匹配 ${address.protocol}//${address.hostname}:${address.port || (address.protocol === 'https:' ? '443' : '80')}`;
      chip.append(el('i', 'dot'), el('span', 'mono', siteLabel(origin)), el('span', 'chip-note', note));
      chips.append(chip);
    }
    const remove = el('button', 'rule-delete', '删除');
    remove.title = '删除规则，这些站点共享来的文件恢复走网络';
    remove.disabled = busy;
    remove.addEventListener('click', () => run(() => deleteRule(rule.fingerprint)));
    const edit = el('button', 'rule-edit', '编辑');
    edit.title = '编辑目标站点的协议、地址、端口和备注';
    edit.setAttribute('aria-label', `编辑共享规则 ${names[rule.fingerprint] || rule.fingerprint}`);
    edit.disabled = busy;
    edit.addEventListener('click', () => startRuleEditing(rule, names));
    const actions = el('div', 'rule-actions');
    actions.append(edit, remove);
    const fingerprint = el('div', 'fp');
    fingerprint.append(fingerprintTag(rule.fingerprint, names));
    row.append(fingerprint, chips, actions);
    return row;
  }));
  const selected = $('rule-fingerprint').value;
  const choices = new Map(rules.map((rule) => [rule.fingerprint, names[rule.fingerprint] || '未命名分组']));
  for (const site of sites) if (site.fingerprint && !choices.has(site.fingerprint)) choices.set(site.fingerprint, names[site.fingerprint] || '已有构建指纹');
  const signature = JSON.stringify([...choices]);
  if ($('rule-fingerprint').dataset.choices !== signature) {
    const create = el('option', '', '新建分组（自动生成标识）');
    create.value = '';
    $('rule-fingerprint').replaceChildren(create, ...[...choices].map(([value, name]) => {
      const option = el('option');
      option.value = value;
      option.textContent = `${name} · ${value}`;
      option.dataset.note = names[value] || '';
      return option;
    }));
    if (choices.has(selected)) $('rule-fingerprint').value = selected;
    $('rule-fingerprint').dataset.choices = signature;
  }
  $('rule-fingerprint').disabled = busy || Boolean(ruleEdit);
}

let busy = false;
let lastView = '';

async function render() {
  if (editing) return;
  const { map, sites } = await getState();
  const { shareRules = [], fingerprintNames = {} } = await chrome.storage.local.get(['shareRules', 'fingerprintNames']);
  const view = JSON.stringify([sites, shareRules, fingerprintNames, Object.keys(map).length, busy, ruleEdit?.fingerprint, armedClear]);
  if (view === lastView) return; // 状态未变化时不重建，避免打断操作
  lastView = view;
  renderSummary(sites, shareRules);
  renderSites(sites, fingerprintNames);
  renderRules(shareRules, map, sites, fingerprintNames);
}

async function run(action) {
  if (busy) return;
  busy = true;
  $('update').disabled = $('clear').disabled = $('rule-save').disabled = $('site-add').disabled = true;
  $('rule-cancel').disabled = true;
  $('rule-fingerprint').disabled = true;
  showFailures([]);
  try {
    await initializeCachePolicy();
    await render();
    await withOperationLock(action);
  } catch (error) {
    if (error.name !== 'AbortError') $('status').textContent = `失败：${error.message}`;
  } finally {
    current = null;
    busy = false;
    $('progress').hidden = true;
    $('stop').disabled = true;
    $('update').disabled = $('clear').disabled = $('rule-save').disabled = $('site-add').disabled = false;
    $('rule-cancel').disabled = false;
    $('rule-fingerprint').disabled = Boolean(ruleEdit);
    await render();
  }
}

// 权限弹窗必须在点击时直接发起，放到 run 里会失去用户手势。
$('site-add').addEventListener('click', async () => {
  try {
    const origin = parseSite();
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!granted) throw new Error('没有获得这个站点的访问权限，未添加。');
    run(() => addSite(origin));
  } catch (e) {
    $('status').textContent = `失败：${e.message}`;
  }
});
$('rule-save').addEventListener('click', async () => {
  try {
    const rule = parseRule();
    const original = ruleEdit && { ...ruleEdit, targets: [...ruleEdit.targets] };
    const granted = await chrome.permissions.request({ origins: rule.targets.map((origin) => `${origin}/*`) });
    if (!granted) throw new Error('没有获得这些站点的访问权限，规则未保存。');
    run(() => saveRule(rule, original));
  } catch (e) {
    $('status').textContent = `失败：${e.message}`;
  }
});
$('rule-cancel').addEventListener('click', () => { resetRuleForm(); scheduleRender(); });
$('rule-fingerprint').addEventListener('change', () => {
  if (!ruleEdit) $('rule-note').value = $('rule-fingerprint').selectedOptions[0]?.dataset.note || '';
});
$('stop').addEventListener('click', () => { if (current) current.stopped = true; });
$('update').addEventListener('click', () => run(update));
$('clear').addEventListener('click', () => run(clearCache));
let renderTimer;
const scheduleRender = () => {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => render().catch((error) => { $('status').textContent = `读取状态失败：${error.message}`; }), 80);
};
chrome.storage.onChanged.addListener(scheduleRender);
chrome.permissions.onAdded.addListener(scheduleRender);
chrome.permissions.onRemoved.addListener(scheduleRender);
initializeCachePolicy().then(scheduleRender).catch((error) => { $('status').textContent = `初始化失败：${error.message}`; });
