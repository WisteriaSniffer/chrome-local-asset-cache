import { DEFAULT_ORIGINS, RESOURCE_TYPES, getOrigins, initializeCachePolicy, assetUrl,
  fingerprintOf, withStateLock, invalidateSiteState, removeKeys } from './common.js';

async function migrateLegacyKeys() {
  await initializeCachePolicy();
  await withStateLock(async () => {
    const { stale } = await chrome.storage.local.get('stale');
    if (stale !== undefined && DEFAULT_ORIGINS[0]) await chrome.storage.local.set({ [`stale:${DEFAULT_ORIGINS[0]}`]: stale });
    await chrome.storage.local.remove(['stale', 'lastEtag', 'buildEtag']);
    // 旧版按 ETag 检测升级时留下的记录，已不再使用。
    await removeKeys('lastEtag:', 'buildEtag:', 'versionUrl:', 'lastPage:');
  });
}
const migrated = migrateLegacyKeys();
const safely = (task) => task.catch((error) => console.error('缓存后台：', error));

// 按资源类型和扩展名筛选，不再限定 /assets/，也支持 /next/js/、/static/ 等目录。
chrome.webRequest.onBeforeRequest.addListener(
  (details) => { safely(recordAsset(details)); },
  { urls: ['https://*/*', 'http://*/*'], types: RESOURCE_TYPES },
);

async function recordAsset({ url, tabId }) {
  url = assetUrl(url);
  if (!url) return;
  const { origin } = new URL(url);
  if (!(await getOrigins()).includes(origin)) return;
  await migrated;
  let invalidated = false;
  await withStateLock(async () => {
    const all = await chrome.storage.local.get(null);
    if (!all.siteOrigins?.includes(origin) || all[`siteOff:${origin}`]) return;
    await chrome.storage.local.set({ [`seen:${url}`]: 1 });
    const expected = all[`shareFingerprint:${origin}`];
    if (!expected) return;
    const observed = [...Object.keys(all).filter((key) => key.startsWith(`seen:${origin}/`)).map((key) => key.slice(5)), url];
    const actual = fingerprintOf([...new Set(observed)]);
    if (actual && actual !== expected) {
      await invalidateSiteState(origin, [url]);
      invalidated = true;
    }
  });
  if (invalidated) await afterInvalidation(tabId);
}

async function afterInvalidation(tabId) {
  await showStaleBadge();
  // 清规则无法阻塞这次加载，重新加载以避免页面混用新旧文件。
  if (tabId >= 0) await chrome.tabs.reload(tabId, { bypassCache: true });
}

async function showStaleBadge() {
  const all = await chrome.storage.local.get(null);
  const stale = Object.entries(all).some(([key, value]) => key.startsWith('stale:') && value && !all[`siteOff:${key.slice(6)}`]);
  await chrome.action.setBadgeText({ text: stale ? '!' : '' });
}
chrome.runtime.onStartup.addListener(() => { safely(showStaleBadge()); });

// 复用管理页，避免一次点击开一个标签页；跨页操作仍有锁保护。
chrome.action.onClicked.addListener(() => {
  safely((async () => {
    const url = chrome.runtime.getURL('manage.html');
    const [tab] = (await chrome.tabs.query({})).filter((item) => item.url === url);
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } else await chrome.tabs.create({ url });
  })());
});
