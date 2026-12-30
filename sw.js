// オフライン対応の Service Worker
// - アプリ本体（HTML・CSS・JS・カードデータ）：通信できるときは最新を使い（network-first）、できないときは保存済みのコピー
// - カード画像・パッケージ画像：保存済みならそれを使う（cache-first）。画像キャッシュは版をまたいで残す
// - 所持データは IndexedDB/localStorage にあり、ここでは扱わない（キャッシュ削除・更新でも消えない）
// - 買取相場データ（data/prices.json）はアプリ本体と別：ここでは保存せず、アプリが最後に正常取得したものを端末内（IndexedDB）に残す
const VERSION = 'v2.2.0';
const APP_CACHE = `pcc-app-${VERSION}`;
const IMAGE_CACHE = 'pcc-images';
const CORE = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/core.js',
  './js/drive.js',
  './data/drive-config.json',
  './data/cards.json',
  './data/boxes.json',
  './data/psa10.json',
  './manifest.webmanifest',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/favicon-32.png',
];
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

function precache() {
  return caches.open(APP_CACHE).then((cache) => cache.addAll(CORE.map((u) => new Request(u, { cache: 'reload' }))));
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('pcc-app-') && k !== APP_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 「最新版を確認・キャッシュ更新」から呼ばれる
self.addEventListener('message', (event) => {
  if (event.data?.type === 'recache') event.waitUntil(precache());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (/\/data\/(prices\.json|prices\.enc|psa10-prices\.enc)$/.test(url.pathname)) return; // 相場データは毎回サーバーへ（アプリ本体の版とは別に更新）
  if (url.pathname.includes('/images/')) event.respondWith(cacheFirst(req));
  else if (ICON_RE.test(url.pathname)) event.respondWith(customIconOr(req, url));
  else event.respondWith(networkFirst(req));
});

// 利用者がこの端末で設定したホーム画面アイコン（pcc-custom-icons）があれば、そちらを返す
const ICON_RE = /\/icons\/(icon-192|icon-512|icon-maskable-512|apple-touch-icon|favicon-32)\.png$/;
const CUSTOM_ICON_CACHE = 'pcc-custom-icons';
async function customIconOr(req, url) {
  const name = url.pathname.match(ICON_RE)[1];
  // caches.open はないときに空のキャッシュを作るので、先に has で確かめる
  const hit = (await caches.has(CUSTOM_ICON_CACHE)) ? await (await caches.open(CUSTOM_ICON_CACHE)).match(`custom/${name}.png`) : null;
  return hit ?? networkFirst(req);
}

async function cacheFirst(req) {
  const cache = await caches.open(IMAGE_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') cache.put(stripQuery(req), res.clone()); // 表示した画像は保存しておく
    return res;
  } catch {
    return new Response('', { status: 504, statusText: 'offline' });
  }
}

async function networkFirst(req) {
  const cache = await caches.open(APP_CACHE);
  try {
    // ブラウザのHTTPキャッシュに残った古い本体を使わないよう、毎回サーバーに更新を確かめる（iPhoneで古い画面が残るのを防ぐ）
    // （ページ移動の要求には設定を付けられないので、同じURLで取り直す）
    const res = await withTimeout(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }), NETWORK_TIMEOUT_MS);
    // 中継サーバーが止まっているとき等の 5xx は「オフライン」とみなして保存済みのコピーを使う
    if (!res.ok && res.status >= 500) throw new Error(`status ${res.status}`);
    if (res.ok && res.type === 'basic') cache.put(stripQuery(req), res.clone());
    return res;
  } catch {
    const hit = (await cache.match(stripQuery(req))) ?? (req.mode === 'navigate' ? await cache.match('./index.html') : null);
    if (hit) return hit;
    return new Response('オフラインのため表示できません', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

function stripQuery(req) {
  const u = new URL(req.url);
  if (!u.search) return req;
  u.search = '';
  return new Request(u.href);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
