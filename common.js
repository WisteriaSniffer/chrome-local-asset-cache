// 默认站点（可选），如配置需与 manifest.json 的 host_permissions 保持一致。
export const DEFAULT_ORIGINS = [];
// 图片可能是验证码、头像或动态报表，不能只凭后缀或文件名哈希认定可长期缓存。
export const RESOURCE_TYPES = ['script', 'stylesheet', 'font'];
export const EXTENSIONS = new Set(['js', 'mjs', 'css', 'woff', 'woff2', 'ttf', 'otf', 'eot']);
const IMAGE_POLICY_VERSION = 2;

function isImageUrl(text) {
  try { return /\.(?:svgz?|png|apng|jpe?g|gif|webp|avif|ico|bmp|tiff?)$/i.test(new URL(text, 'https://cache.invalid/').pathname); }
  catch { return false; }
}

// 管理页之间串行操作；后台失效只取短锁，不会被长时间下载挡住。
export const withStateLock = (action) => navigator.locks.request('cache-state', action);
export const withOperationLock = (action) => navigator.locks.request('cache-operation', { ifAvailable: true }, (lock) => {
  if (!lock) throw new Error('另一个管理页正在操作缓存，请等它完成。');
  return action();
});

export function assetUrl(text, origin) {
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || (origin && url.origin !== origin)) return null;
    if (!EXTENSIONS.has(url.pathname.split('.').pop().toLowerCase()) || /[*^|]/.test(url.href)) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

// 从旧版本的权限及缓存迁移一次。以后配置列表与权限分开保存，精确区分端口。
export async function initializeOrigins() {
  const existing = await chrome.storage.local.get('siteOrigins');
  if (existing.siteOrigins) return;
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    if (all.siteOrigins) return;
    const { origins = [] } = await chrome.permissions.getAll();
    const candidates = new Set(DEFAULT_ORIGINS);
    for (const pattern of origins) {
      if (/^https?:\/\//.test(pattern) && !pattern.includes('*.') && !pattern.includes('://*')) {
        try { candidates.add(new URL(pattern.replace(/\/\*$/, '')).origin); } catch { /* 非精确主机 */ }
      }
    }
    for (const key of Object.keys(all)) {
      if (key.startsWith('seen:') || key.startsWith('map:')) {
        try { candidates.add(new URL(key.slice(key.indexOf(':') + 1)).origin); } catch { /* 旧键 */ }
      }
    }
    const granted = await Promise.all([...candidates].map(async (origin) => (
      await chrome.permissions.contains({ origins: [`${origin}/*`] }) ? origin : null
    )));
    await chrome.storage.local.set({ siteOrigins: granted.filter(Boolean).sort() });
  });
}

export async function registerOrigins(origins) {
  await initializeOrigins();
  await withStateLock(async () => {
    const { siteOrigins = [] } = await chrome.storage.local.get('siteOrigins');
    await chrome.storage.local.set({ siteOrigins: [...new Set([...siteOrigins, ...origins.map((o) => new URL(o).origin)])].sort() });
  });
}

// 动态规则跨扩展升级保留，必须显式撤销旧图片规则，不能只改新资源的筛选条件。
export async function initializeCachePolicy() {
  await initializeOrigins();
  if ((await chrome.storage.local.get('cachePolicyVersion')).cachePolicyVersion === IMAGE_POLICY_VERSION) return;
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    if (all.cachePolicyVersion === IMAGE_POLICY_VERSION) return;
    const rules = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = [], addRules = [], removedUrls = new Set(), affected = new Set();
    for (const rule of rules) {
      const filter = rule.condition.urlFilter;
      const url = filter?.startsWith('|') && filter.endsWith('|') ? filter.slice(1, -1) : null;
      const types = rule.condition.resourceTypes;
      const imageFile = isImageUrl(url || '') || isImageUrl(rule.action.redirect?.extensionPath || rule.action.redirect?.url || '');
      const imageOnly = types?.length && types.every((type) => type === 'image');
      if (imageFile || imageOnly) {
        removeRuleIds.push(rule.id);
        if (url) removedUrls.add(url);
      } else if (!types || types.includes('image')) {
        removeRuleIds.push(rule.id);
        addRules.push({ ...rule, condition: { ...rule.condition, resourceTypes: types ? types.filter((type) => type !== 'image') : RESOURCE_TYPES } });
      }
    }
    const removeKeys = [];
    for (const key of Object.keys(all)) {
      if (/^(?:map|seen|shared):/.test(key)) {
        const url = key.slice(key.indexOf(':') + 1);
        if (isImageUrl(url) || removedUrls.has(url)) {
          removeKeys.push(key);
          try { affected.add(new URL(url).origin); } catch { /* 旧键 */ }
        }
      } else if (key.startsWith('fileMeta:') && isImageUrl(key.slice(9))) removeKeys.push(key);
    }
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
    await chrome.storage.local.remove(removeKeys);
    await chrome.storage.local.set({
      cachePolicyVersion: IMAGE_POLICY_VERSION,
      ...Object.fromEntries([...affected].map((origin) => [`epoch:${origin}`, (all[`epoch:${origin}`] ?? 0) + 1])),
    });
  });
}

// 插件只碰有访问权限的站点：默认站点，加上用户添加并在 Chrome 弹窗里确认过的站点。
export async function getOrigins() {
  await initializeOrigins();
  const { siteOrigins = [] } = await chrome.storage.local.get('siteOrigins');
  const granted = await Promise.all(siteOrigins.map(async (origin) => (
    await chrome.permissions.contains({ origins: [`${origin}/*`] }) ? origin : null
  )));
  return granted.filter(Boolean);
}

// 构建指纹：打包时写进文件名或查询串的哈希，比如 index.9ad31e451eb3dc38.js。
// 重复哈希只作为候选构建指纹，共享前仍需确认构建相同。
export function fingerprintOf(urls) {
  const counts = new Map();
  for (const url of urls) {
    if (!/\.(?:m?js|css)(?:[?#]|$)/i.test(url)) continue;
    const token = url.match(/[/.?=_-]([0-9a-f]{12,})(?:\.(?:m?js|css))?(?:[?#].*)?$/i)?.[1]?.toLowerCase();
    if (token) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // 单文件哈希不能证明是整个构建的版本；有歧义时不猜。
  return ranked[0]?.[1] >= 2 && ranked[0][1] > (ranked[1]?.[1] ?? 0) ? ranked[0][0] : null;
}

// 每个 URL 一个 key（seen:<url>、map:<url>），避免并发读改写时互相覆盖。
export async function getState() {
  const all = await chrome.storage.local.get(null);
  const map = {};
  const seen = [];
  for (const [key, value] of Object.entries(all)) {
    if (key.startsWith('map:') && assetUrl(key.slice(4))) map[key.slice(4)] = value;
    else if (key.startsWith('seen:') && assetUrl(key.slice(5))) seen.push(key.slice(5));
  }
  const pending = seen.filter((url) => !(url in map));
  const inSite = (origin) => (url) => url.startsWith(`${origin}/`);
  const sites = (await getOrigins()).map((origin) => {
    const files = Object.keys(map).filter(inSite(origin));
    const waiting = pending.filter(inSite(origin));
    const group = (all.shareRules || []).find((rule) => rule.generated && rule.targets.includes(origin));
    return {
      origin,
      files,
      cached: files.length,
      pending: waiting,
      fingerprint: fingerprintOf([...files, ...waiting]),
      groupFingerprint: group?.fingerprint || null,
      observedFingerprint: fingerprintOf(seen.filter(inSite(origin))),
      stale: Boolean(all[`stale:${origin}`]),
      enabled: !all[`siteOff:${origin}`],
      epoch: all[`epoch:${origin}`] ?? 0,
      shareBlocked: all[`shareBlocked:${origin}`],
    };
  });
  return { map, sites };
}

// 调用者必须持有 cache-state 锁；epoch 使已在下载的旧任务无法再提交。
export async function resetSiteState(origin) {
  const key = `epoch:${origin}`;
  const { [key]: epoch = 0 } = await chrome.storage.local.get(key);
  await chrome.storage.local.set({ [key]: epoch + 1 });
  await clearRules(origin);
  await removeKeys(`map:${origin}/`, `seen:${origin}/`, `shared:${origin}/`);
  await chrome.storage.local.remove([`shareFingerprint:${origin}`, `shareGroup:${origin}`]);
}

// 调用者必须持有 cache-state 锁。
export async function invalidateSiteState(origin, keepUrls = []) {
  const key = `shareFingerprint:${origin}`, groupKey = `shareGroup:${origin}`;
  const values = await chrome.storage.local.get([key, groupKey]);
  const fingerprint = values[groupKey] || values[key];
  await chrome.storage.local.set({ [`stale:${origin}`]: true, ...(fingerprint && { [`shareBlocked:${origin}`]: fingerprint }) });
  await resetSiteState(origin);
  if (keepUrls.length) await chrome.storage.local.set(Object.fromEntries(keepUrls.map((url) => [`seen:${url}`, 1])));
}

// 只移除指定 URL 的规则，比如删除共享规则时。
export async function removeRulesFor(urls) {
  const wanted = new Set(urls.map((url) => `|${url}|`));
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = rules.filter((r) => wanted.has(r.condition.urlFilter)).map((r) => r.id);
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
}

// 不传 origin 时清除全部站点的规则。
export async function clearRules(origin) {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  const prefix = origin ? `|${origin}/` : '|';
  const removeRuleIds = rules.filter((r) => r.condition.urlFilter.startsWith(prefix)).map((r) => r.id);
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds });
}

// 前缀必须以 / 结尾：https://1.2.3.4:5000 是 https://1.2.3.4:50001 的前缀。
export async function removeKeys(...prefixes) {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter((key) => prefixes.some((p) => key.startsWith(p)));
  await chrome.storage.local.remove(keys);
}
