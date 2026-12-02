// ポケモンカードコレクション — 画面の処理
import {
  Store, emptyState, prepareCatalog, totals, seriesStats, countOf, setCount, parseCount, clearOwned,
  filterCards, raritiesOf, rarityStats, allCards, exportBackup, parseBackup, orphanIds, MAX_COUNT,
} from './core.js';

export const APP_VERSION = '1.6.0';
const IMAGE_CACHE = 'pcc-images'; // sw.js と同じ名前（版をまたいで残す）

const $main = document.getElementById('main');
const $title = document.getElementById('title');
const $back = document.getElementById('back');
const $save = document.getElementById('savestate');
const $viewer = document.getElementById('viewer');
const $toast = document.getElementById('toast');

const store = new Store();
let catalog = null;
let state = emptyState();
let saveChain = Promise.resolve();
/** 一覧画面の絞り込み条件（シリーズごとに保持） */
const filters = {};
let viewerList = [];
let viewerIndex = -1;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n).toLocaleString('ja-JP');
/** 達成率は小数第1位まで表示（66.7・0.0・100.0） */
const pct = (r) => r.toFixed(1);
/** 移行前（旧形式）の控え（なければ null） */
let v1Saved = null;

function toast(msg, error = false) {
  $toast.textContent = msg;
  $toast.classList.toggle('error', error);
  $toast.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.remove('show'), error ? 4000 : 1800);
}

// ---------- 保存（変更のたびに自動保存。順番に実行して、古い内容で上書きしない） ----------

function persist() {
  const snapshot = state;
  $save.textContent = '保存中…';
  saveChain = saveChain
    .then(() => store.save(snapshot))
    .then(({ state: saved }) => {
      if (state === snapshot) state = saved;
      $save.textContent = '保存済み';
    })
    .catch((e) => {
      $save.textContent = '未保存';
      toast(e.message || '保存できませんでした', true);
    });
  return saveChain;
}

// ---------- 画像パック（公開版：画像はこの端末の中だけに保存する） ----------

/** 'local'＝サーバーに画像あり（PCの個人用）／'import'＝画像パックを端末に取り込む（公開版）／'none'＝画像なし */
let imageMode = 'local';
let packInfo = null;
const PACK_MAGIC = 'PCCPACK1';
const packInfoUrl = () => new URL('images/pack-info.json', location.href).href;

async function readPackInfo() {
  if (!('caches' in window)) return null;
  try {
    const res = await (await caches.open(IMAGE_CACHE)).match(packInfoUrl());
    return res ? await res.json() : null;
  } catch {
    return null;
  }
}

/** 画像パックがないとき：画像の場所を外して代替表示にする（存在しない画像を読みに行かない） */
function stripImages() {
  for (const s of catalog.series) {
    s.package = null;
    for (const c of s.cards) c.image = null;
  }
}

/** カードデータに載っている画像の場所（取り込んでよいファイルの一覧） */
function knownImagePaths() {
  const set = new Map();
  for (const s of rawImagePaths.series) {
    if (s.package) set.set(s.package, true);
    for (const p of s.cards) set.set(p, true);
  }
  return set;
}
let rawImagePaths = { series: [] };

/**
 * 画像パック（.pccpack）を読む。形式：'PCCPACK1'（8バイト）＋見出しの長さ（4バイト）＋見出しJSON＋画像データ。
 * 見出し：{ app, format, createdAt, dataVersion, files: [{ path, type, offset, size }] }（offset は画像データの先頭から）
 */
async function readPackHeader(file) {
  const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (new TextDecoder().decode(head.slice(0, 8)) !== PACK_MAGIC) throw new Error('画像パックのファイルではありません（.pccpack を選んでください）。');
  const len = new DataView(head.buffer).getUint32(8, true);
  if (len <= 0 || len > 2 * 1024 * 1024) throw new Error('画像パックが壊れています。');
  let h;
  try {
    h = JSON.parse(new TextDecoder().decode(await file.slice(12, 12 + len).arrayBuffer()));
  } catch {
    throw new Error('画像パックが壊れています（見出しを読めません）。');
  }
  if (h.app !== 'pokemon-card-collection' || h.format !== 1 || !Array.isArray(h.files)) throw new Error('このアプリの画像パックではありません。');
  const known = knownImagePaths();
  const base = 12 + len;
  const images = [], icons = [];
  for (const f of h.files) {
    const icon = typeof f.path === 'string' && PACK_ICON_RE.exec(f.path);
    const okPath = icon ? f.type === 'image/png' : typeof f.path === 'string' && known.has(f.path);
    if (!okPath || !/^image\/(jpeg|png|webp)$/.test(f.type) || !(f.size > 0) || base + f.offset + f.size > file.size) {
      throw new Error(`画像パックの中身が正しくありません（${String(f.path).slice(0, 40)}）。`);
    }
    (icon ? icons : images).push(icon ? { ...f, name: icon[1] } : f);
  }
  // ホーム画面アイコンは5種類そろっているときだけ使う
  if (icons.length && new Set(icons.map((f) => f.name)).size !== ICON_SIZES.length) throw new Error('画像パックのホーム画面アイコンが足りません。');
  return { ...h, base, images, icons };
}
/** 画像パックに入っているホーム画面アイコン（取り込むと、この端末のアイコンとして自動で設定する） */
const PACK_ICON_RE = /^icons\/custom\/(icon-512|icon-192|apple-touch-icon|favicon-32|icon-maskable-512)\.png$/;

// ---------- iPhone：Safari とホーム画面のアプリの違い ----------

/** iPhone・iPad（iPadOS は Mac と名乗るので、タッチ対応かどうかでも判定） */
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
/** ホーム画面に追加したアプリとして開いているか */
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

async function saveIconsFromPack(file, h) {
  const ic = await caches.open(CUSTOM_ICON_CACHE);
  for (const f of h.icons) {
    const start = h.base + f.offset;
    await ic.put(`custom/${f.name}.png`, new Response(file.slice(start, start + f.size, 'image/png'), { headers: { 'Content-Type': 'image/png' } }));
  }
}

/** iPhone の Safari で画像パックを選んだとき：アイコンだけ設定して、ホーム画面に追加する手順を案内する */
async function iosSafariSetup(file, h) {
  const owned = totals(catalog, state).owned;
  const ok = await confirmDialog({
    title: 'iPhoneのSafariで開いています',
    body: `<p data-test="iosnote">iPhoneでは、<b>Safariとホーム画面のアプリは保存場所が別</b>です。ここで画像を取り込んでも、ホーム画面のアプリでは表示されません。</p>
      <p>${h.icons.length ? 'ここでは<b>ホーム画面のアイコンだけ</b>を設定します（すぐに終わります）。' : 'この画像パックにはアイコンが入っていません。'}画像（${h.images.length}枚）は、ホーム画面に追加したアプリの中で1回だけ取り込みます。</p>`,
    ok: h.icons.length ? 'アイコンを設定する' : '閉じる',
  });
  if (!ok) return;
  if (h.icons.length) {
    try {
      await saveIconsFromPack(file, h);
      await applyCustomIcon();
    } catch (err) {
      await confirmDialog({ title: 'アイコンを設定できませんでした', body: `<p class="warn">${esc(err?.message ?? '')}</p>`, ok: '閉じる', cancel: false });
      return;
    }
  }
  const step = await confirmDialog({
    title: 'ホーム画面に追加してください',
    body: `<ol class="steps" data-test="iossteps">
      ${owned ? `<li><b>先に「バックアップを保存」</b>してください（Safariで付けた所持チェック ${owned} 種類をアプリに移すため）。下のボタンで保存できます。</li>` : ''}
      <li>画面下の<b>共有ボタン</b>（四角から矢印）→<b>「ホーム画面に追加」</b>。${h.icons.length ? 'アイコンはカビゴンになります。' : ''}</li>
      <li>ホーム画面の<b>「ポケカコレ」</b>を開き、「保存・設定」→<b>「画像パックを取り込む」</b>で同じファイル（${esc(file.name)}）を選ぶ。</li>
      ${owned ? '<li>アプリの中で<b>「バックアップから復元」</b>を選び、保存したバックアップを読み込む。</li>' : ''}
      </ol>
      <p class="note">すでにホーム画面に追加している場合は、アイコンを変えるために一度削除して追加し直します。削除するとアプリの中の所持チェックと画像も消えるので、先にアプリの中でもバックアップを保存してください。</p>`,
    ok: owned ? 'バックアップを保存' : 'わかりました',
    cancel: !!owned,
  });
  if (step && owned) doExport();
  if ($main.querySelector('#iconstate')) renderSettings();
}

async function importPack(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let h;
  try {
    h = await readPackHeader(file);
  } catch (err) {
    await confirmDialog({ title: '取り込めません', body: `<p class="warn">${esc(err.message)}</p>`, ok: '閉じる', cancel: false });
    return;
  }
  // iPhone の Safari：ホーム画面のアプリとは保存場所が別なので、ここで画像を取り込んでもアプリでは使えない。
  // アイコン（ホーム画面に追加するときに Safari のページから決まる）だけを設定し、画像はアプリの中で取り込んでもらう
  if (isIOS() && !isStandalone()) {
    await iosSafariSetup(file, h);
    return;
  }
  const mb = (file.size / 1024 / 1024).toFixed(0);
  const ok = await confirmDialog({
    title: '画像パックを取り込みますか？',
    body: `<p class="note">ファイル：<span data-test="packname">${esc(file.name)}</span></p>
      <p>画像 <b>${h.images.length}</b> 枚（約${mb}MB）をこの端末に保存します。</p>
      ${h.icons.length ? '<p data-test="packicons">ホーム画面のアイコン（5サイズ）も入っています。取り込むと、この端末のアイコンとして自動で設定します。</p>' : ''}
      <p class="note">作成日：${esc(h.createdAt?.slice(0, 10) ?? '?')}／カードデータ：${esc(h.dataVersion ?? '?')}</p>
      <p class="note">画像は公式サイトのものです。この端末で個人的に楽しむためだけに使い、画像パックをほかの人に渡したり、公開したりしないでください。</p>`,
    ok: '取り込む',
  });
  if (!ok) return;
  try { await navigator.storage?.persist?.(); } catch {}
  const cache = await caches.open(IMAGE_CACHE);
  const $st = document.getElementById('packstate');
  const $bar = document.getElementById('packbar');
  let done = 0;
  try {
    for (const f of h.images) {
      const start = h.base + f.offset;
      const blob = file.slice(start, start + f.size, f.type);
      await cache.put(new URL(f.path, location.href).href, new Response(blob, { headers: { 'Content-Type': f.type, 'Content-Length': String(f.size) } }));
      done++;
      if (done % 10 === 0 || done === h.images.length) {
        if ($st?.isConnected) $st.textContent = `取り込み中… ${done} / ${h.images.length}`;
        if ($bar?.isConnected) $bar.style.width = `${(done / h.images.length) * 100}%`;
      }
    }
    // ホーム画面アイコン：「ホーム画面のアイコン（この端末だけ）」と同じ保存場所に入れる（取り込んだ画像の削除では消えない）
    if (h.icons.length) await saveIconsFromPack(file, h);
    const info = { createdAt: h.createdAt, dataVersion: h.dataVersion, count: h.images.length, icons: h.icons.length > 0, bytes: file.size, importedAt: new Date().toISOString() };
    await cache.put(packInfoUrl(), new Response(JSON.stringify(info), { headers: { 'Content-Type': 'application/json' } }));
  } catch (err) {
    const quota = err?.name === 'QuotaExceededError';
    await confirmDialog({ title: '取り込みを完了できませんでした', body: `<p class="warn">${quota ? '端末の空き容量が足りません。' : esc(err?.message ?? '保存できませんでした')}（${done} / ${h.images.length} 枚まで保存）</p><p class="note">所持データは変更していません。</p>`, ok: '閉じる', cancel: false });
    return;
  }
  toast(h.icons.length ? '画像とホーム画面のアイコンを取り込みました' : '画像を取り込みました');
  setTimeout(() => location.reload(), 500);
}

async function deletePack() {
  const ok = await confirmDialog({ title: '取り込んだ画像を削除しますか？', body: '<p>この端末に保存したカード画像・パック写真を削除します。所持データは消えません。</p>', ok: '削除する', danger: true });
  if (!ok) return;
  const cache = await caches.open(IMAGE_CACHE);
  for (const req of await cache.keys()) if (new URL(req.url).pathname.includes('/images/')) await cache.delete(req);
  toast('画像を削除しました');
  setTimeout(() => location.reload(), 500);
}

// ---------- ホーム画面のアイコン（利用者がこの端末で設定。サーバーには送らない） ----------

const CUSTOM_ICON_CACHE = 'pcc-custom-icons'; // sw.js と同じ名前
const ICON_SIZES = [['icon-512', 512, 1], ['icon-192', 192, 1], ['apple-touch-icon', 180, 1], ['favicon-32', 32, 1], ['icon-maskable-512', 512, 0.8]];
let customIcon = null; // { 'apple-touch-icon': dataURL, ... }

const blobToDataURL = (b) => new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(b); });

async function loadCustomIcon() {
  if (!('caches' in window)) return null;
  try {
    if (!(await caches.has(CUSTOM_ICON_CACHE))) return null; // ないときに空のキャッシュを作らない
    const c = await caches.open(CUSTOM_ICON_CACHE);
    const out = {};
    for (const [n] of ICON_SIZES) {
      const r = await c.match(`custom/${n}.png`);
      if (!r) return null;
      out[n] = await blobToDataURL(await r.blob());
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 設定したアイコンを使う。iPhone は「ホーム画面に追加」したときのページの apple-touch-icon を使うので、ここで差し替える。
 * マニフェストのアイコン（icons/*.png）は sw.js がこの端末のアイコンを返す。
 */
async function applyCustomIcon() {
  customIcon = await loadCustomIcon();
  if (!customIcon) return;
  document.querySelector('link[rel="apple-touch-icon"]')?.setAttribute('href', customIcon['apple-touch-icon']);
  document.querySelector('link[rel="icon"]')?.setAttribute('href', customIcon['favicon-32']);
}

/** 背景（四隅の平均色）と違う部分を見つけ、その中心で正方形に切り抜く範囲を決める */
function autoCrop(bmp) {
  const W = bmp.width, H = bmp.height;
  const scale = Math.min(1, 400 / Math.max(W, H)); // 計算は縮小して行う
  const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
  const g = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const px = (x, y) => { const i = (y * w + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
  const k = Math.max(1, Math.round(Math.min(w, h) * 0.02));
  let bg = [0, 0, 0], n = 0;
  for (const [x0, y0] of [[0, 0], [w - k, 0], [0, h - k], [w - k, h - k]]) for (let y = y0; y < y0 + k; y++) for (let x = x0; x < x0 + k; x++) { const p = px(x, y); bg = bg.map((v, j) => v + p[j]); n++; }
  bg = bg.map((v) => Math.round(v / n));
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = px(x, y);
    if (Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 60) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  }
  if (maxX < 0) { minX = 0; minY = 0; maxX = w - 1; maxY = h - 1; }
  const side = Math.min(W, H, Math.round((Math.max(maxX - minX + 1, maxY - minY + 1) / scale) * 1.16));
  const cx = ((minX + maxX) / 2) / scale, cy = ((minY + maxY) / 2) / scale;
  return { bg, side, cx, cy, W, H };
}

function cropRect(a, zoom, dx, dy) {
  const side = Math.min(a.W, a.H, a.side / zoom);
  const sx = Math.max(0, Math.min(a.W - side, a.cx - side / 2 + dx * a.W));
  const sy = Math.max(0, Math.min(a.H - side, a.cy - side / 2 + dy * a.H));
  return { sx, sy, side };
}

function drawIcon(ctx, bmp, a, r, size, scale) {
  ctx.fillStyle = `rgb(${a.bg.join(',')})`;
  ctx.fillRect(0, 0, size, size);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const inner = Math.round(size * scale), off = Math.round((size - inner) / 2);
  ctx.drawImage(bmp, r.sx, r.sy, r.side, r.side, off, off, inner, inner);
}

async function pickIcon(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let bmp;
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('画像が大きすぎます（20MBまで）。');
    bmp = await createImageBitmap(file);
  } catch (err) {
    await confirmDialog({ title: 'この画像は使えません', body: `<p class="warn">${esc(err?.message ?? '画像を読み込めませんでした。')}</p>`, ok: '閉じる', cancel: false });
    return;
  }
  const a = autoCrop(bmp);
  let zoom = 1, dx = 0, dy = 0;
  const dlg = document.createElement('dialog');
  dlg.innerHTML = `<form method="dialog" class="dlg"><h2>アイコンの範囲</h2>
    <p class="note">元の画像を正方形に切り抜きます（描き直しはしません）。自動で中央に合わせています。</p>
    <div class="iconedit"><canvas id="iconcanvas" width="180" height="180" aria-label="アイコンのプレビュー"></canvas></div>
    <label class="slider">拡大 <input type="range" id="iz" min="100" max="300" value="100"></label>
    <label class="slider">左右 <input type="range" id="ix" min="-50" max="50" value="0"></label>
    <label class="slider">上下 <input type="range" id="iy" min="-50" max="50" value="0"></label>
    <div class="btns"><button type="button" class="btn" id="iauto">自動に戻す</button><button class="btn" value="cancel">キャンセル</button><button class="btn primary" value="ok">このアイコンにする</button></div></form>`;
  document.body.appendChild(dlg);
  const ctx = dlg.querySelector('#iconcanvas').getContext('2d');
  const draw = () => drawIcon(ctx, bmp, a, cropRect(a, zoom, dx, dy), 180, 1);
  const bind = (id, fn) => dlg.querySelector(id).addEventListener('input', (ev) => { fn(Number(ev.target.value)); draw(); });
  bind('#iz', (v) => { zoom = v / 100; });
  bind('#ix', (v) => { dx = v / 200; });
  bind('#iy', (v) => { dy = v / 200; });
  dlg.querySelector('#iauto').addEventListener('click', () => { zoom = 1; dx = 0; dy = 0; for (const [id, v] of [['#iz', 100], ['#ix', 0], ['#iy', 0]]) dlg.querySelector(id).value = v; draw(); });
  draw();
  const ok = await new Promise((resolve) => {
    dlg.addEventListener('close', () => { resolve(dlg.returnValue === 'ok'); dlg.remove(); }, { once: true });
    dlg.showModal();
  });
  if (!ok) return;
  const r = cropRect(a, zoom, dx, dy);
  try {
    const cache = await caches.open(CUSTOM_ICON_CACHE);
    for (const [name, size, scale] of ICON_SIZES) {
      const cv = new OffscreenCanvas(size, size);
      drawIcon(cv.getContext('2d'), bmp, a, r, size, scale);
      const blob = await cv.convertToBlob({ type: 'image/png' });
      await cache.put(`custom/${name}.png`, new Response(blob, { headers: { 'Content-Type': 'image/png' } }));
    }
  } catch (err) {
    await confirmDialog({ title: '保存できませんでした', body: `<p class="warn">${esc(err?.message ?? '')}</p>`, ok: '閉じる', cancel: false });
    return;
  }
  toast('アイコンを設定しました');
  setTimeout(() => location.reload(), 500);
}

async function resetIcon() {
  const ok = await confirmDialog({ title: '標準のアイコンに戻しますか？', body: '<p>この端末で設定したアイコンを削除します。所持チェックと取り込んだ画像はそのままです。</p>', ok: '戻す' });
  if (!ok) return;
  await caches.delete(CUSTOM_ICON_CACHE);
  toast('標準のアイコンに戻しました');
  setTimeout(() => location.reload(), 500);
}

// ---------- 起動 ----------

async function boot() {
  try {
    const res = await fetch('data/cards.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`カードデータを読み込めませんでした（${res.status}）`);
    catalog = prepareCatalog(await res.json());
    imageMode = catalog.imageMode ?? 'local';
    rawImagePaths = { series: catalog.series.map((s) => ({ package: s.package, cards: s.cards.map((c) => c.image).filter(Boolean) })) };
    if (imageMode === 'import') {
      // 公開版：画像は配信しない。この端末に画像パックを取り込んだときだけ、端末内の画像を表示する
      packInfo = await readPackInfo();
      if (!packInfo) stripImages();
    }
  } catch (e) {
    $main.innerHTML = `<div class="panel"><h2>読み込みエラー</h2><p class="warn">${esc(e.message)}</p><p class="note">所持データは変更していません。</p></div>`;
    return;
  }
  const loaded = await store.load();
  if (loaded) state = loaded.state;
  $save.textContent = loaded ? '保存済み' : '';
  v1Saved = await store.v1Backup();
  // 旧形式（所持・未所持）から所持枚数の形式へ移行したとき（1回だけ）
  const mg = loaded?.migration;
  if (mg) {
    if (mg.saved) setTimeout(() => toast(`所持データを枚数管理に移行しました（所持 ${mg.count} 種類 → 各1枚）`), 300);
    else setTimeout(() => toast('所持データの移行を保存できませんでした（元のデータはそのまま残しています）', true), 300);
  }
  await applyCustomIcon();
  window.addEventListener('hashchange', route);
  route();
  registerSW();
}

function route() {
  const h = location.hash.replace(/^#/, '') || '/';
  // #/s/シリーズコード（all＝全シリーズ）。?r=レアリティ で、そのレアリティに絞り込んで開く
  const m = h.match(/^\/s\/([^/?]+)(?:\?r=([^&]*))?$/);
  if ($viewer.open) $viewer.close();
  document.querySelectorAll('.tabbar a').forEach((a) => a.removeAttribute('aria-current'));
  const code = m ? decodeURIComponent(m[1]) : null;
  if (m && (code === ALL || catalog.series.some((s) => s.code === code))) {
    if (m[2] !== undefined) filters[code] = { own: 'all', rarity: decodeURIComponent(m[2]), q: '' };
    renderList(code);
    document.querySelector('.tabbar a[data-tab="home"]').setAttribute('aria-current', 'page');
  } else if (h === '/settings') {
    renderSettings();
    document.querySelector('.tabbar a[data-tab="settings"]').setAttribute('aria-current', 'page');
  } else {
    renderHome();
    document.querySelector('.tabbar a[data-tab="home"]').setAttribute('aria-current', 'page');
  }
}

// ---------- ホーム ----------

function renderHome() {
  $title.textContent = 'ポケカコレクション';
  $back.classList.add('hidden');
  const t = totals(catalog, state);
  const orphans = orphanIds(catalog, state).length;
  // 画像パックがまだのときの案内（iPhone の Safari では、ホーム画面に追加してからアプリの中で取り込む）
  let guide = '';
  if (imageMode === 'import' && !packInfo) {
    guide = isIOS() && !isStandalone()
      ? `<section class="panel guide" data-test="guide-ios-safari"><h2>iPhoneでの使い方</h2>
          <ol class="steps"><li>「保存・設定」→「画像パックを選んでアイコンを設定」で画像パックを選ぶと、<b>ホーム画面のアイコンだけ</b>設定します（すぐに終わります）。</li>
          <li>共有ボタン →「ホーム画面に追加」。</li><li>ホーム画面のアプリを開き、<b>アプリの中で</b>画像パックを取り込みます（1回だけ）。</li></ol>
          <p class="note">Safariとホーム画面のアプリは保存場所が別のため、画像と所持チェックはアプリの中で使ってください。</p>
          <div class="btns"><a class="btn primary" href="#/settings">保存・設定へ</a></div></section>`
      : `<section class="panel guide" data-test="guide-import"><h2>カード画像を表示するには</h2>
          <p>「保存・設定」→「画像パックを取り込む」で、画像パック（ポケモンカード画像集.pccpack）を1回取り込みます。</p>
          ${t.owned === 0 && isIOS() ? '<p class="note">Safariで付けた所持チェックは、Safariで保存したバックアップを「バックアップから復元」で読み込むと移せます。</p>' : ''}
          <div class="btns"><a class="btn primary" href="#/settings">保存・設定へ</a></div></section>`;
  }
  $main.innerHTML = `${guide}
    <section class="panel overall" aria-label="全シリーズの集計">
      <div class="note" style="color:#dfe6f5">全シリーズのコンプリート率</div>
      <div class="rate" data-test="total-rate">${pct(t.rate)}<small>%</small></div>
      <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${t.rate}"><span style="width:${t.rate}%"></span></div>
      <div class="stats">
        <div><b data-test="total-owned">${fmt(t.owned)}</b><span>所持種類</span></div>
        <div><b data-test="total-missing">${fmt(t.missing)}</b><span>未所持種類</span></div>
        <div><b data-test="total-all">${fmt(t.total)}</b><span>全種類</span></div>
        <div><b data-test="total-copies">${fmt(t.copies)}</b><span>総所持枚数</span></div>
        <div><b data-test="total-dupes">${fmt(t.dupes)}</b><span>重複枚数</span></div>
        <div><a class="alllink" href="#/s/all">全カード<br>一覧 ›</a></div>
      </div>
    </section>
    <div class="series-list">
      ${catalog.series.map((s) => {
        const st = seriesStats(state, s);
        return `<a class="series" href="#/s/${encodeURIComponent(s.code)}" data-series="${esc(s.code)}">
          <div class="pkg">${s.package ? `<img src="${esc(s.package)}" alt="${esc(s.name)} パッケージ" loading="lazy" data-pkg="${esc(s.code)}">` : pkgFaceHtml(s)}</div>
          <div class="info">
            <span class="code">${esc(s.code)}</span>
            <div class="name">${esc(s.name)}</div>
            <div class="nums"><span><b data-test="owned">${st.owned}</b> / <span data-test="total">${st.total}</span> 種類</span><span class="r" data-test="rate">${pct(st.rate)}%</span></div>
            <div class="bar" role="progressbar" aria-label="${esc(s.name)}の達成率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${st.rate}"><span style="width:${st.rate}%"></span></div>
            <div class="note sub" data-test="sub">${st.complete ? '<span class="complete">★ COMPLETE</span>' : `未所持 <b data-test="missing">${st.missing}</b> 種類`}・計 <b data-test="copies">${fmt(st.copies)}</b> 枚・重複 <b data-test="dupes">${fmt(st.dupes)}</b> 枚</div>
          </div>
          <span class="chev" aria-hidden="true">›</span>
        </a>`;
      }).join('')}
    </div>
    <section class="panel" aria-label="レアリティ別の集計">
      <h2>レアリティ別の集計</h2>
      <div class="seg rscope" role="group" aria-label="集計するシリーズ">
        ${[[ALL, '全シリーズ'], ...catalog.series.map((s) => [s.code, s.code])].map(([c, l]) => `<button type="button" data-rscope="${esc(c)}" aria-pressed="${rarityScope === c}">${esc(l)}</button>`).join('')}
      </div>
      <div id="rtable">${rarityTableHtml(rarityScope)}</div>
      <p class="note">項目をタップすると、そのレアリティのカード一覧を開きます。達成率は所持種類数÷全種類数（重複は数えません）。</p>
    </section>
    ${orphans ? `<p class="note">※ 現在のカード一覧にないカード管理IDの所持記録が ${orphans} 件あります（集計対象外として保持しています）。</p>` : ''}
  `;
  $main.querySelectorAll('[data-rscope]').forEach((b) => b.addEventListener('click', () => {
    rarityScope = b.dataset.rscope;
    $main.querySelectorAll('[data-rscope]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    $main.querySelector('#rtable').innerHTML = rarityTableHtml(rarityScope);
  }));
}

// ---------- レアリティ別の集計 ----------

/** 全シリーズをまとめた一覧（#/s/all） */
const ALL = 'all';
let rarityScope = ALL;
const scopeSeries = (code) => (code === ALL ? { code: ALL, name: '全シリーズ', cards: allCards(catalog) } : catalog.series.find((s) => s.code === code));
const rarityLabel = (r) => (r === 'なし' ? '表記なし' : r);

/** レアリティごとの行（タップでそのレアリティのカード一覧へ）。レアリティはカードデータから自動で集める */
function rarityTableHtml(code) {
  const s = scopeSeries(code);
  const rows = rarityStats(state, s.cards, catalog.rarityOrder ?? []);
  return `<div class="rlist" data-scope="${esc(code)}">${rows.map((r) => `
    <a class="rrow" href="#/s/${encodeURIComponent(code)}?r=${encodeURIComponent(r.rarity)}" data-rarity="${esc(r.rarity)}">
      <span class="rname">${esc(rarityLabel(r.rarity))}</span>
      <span class="rnums"><span><b data-k="owned">${r.owned}</b> / <span data-k="total">${r.total}</span> 種類</span><span class="rrate" data-k="rate">${pct(r.rate)}%</span></span>
      <span class="bar" role="progressbar" aria-label="${esc(rarityLabel(r.rarity))}の達成率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${r.rate}"><span style="width:${r.rate}%"></span></span>
      <span class="rsub">未所持 <b data-k="missing">${r.missing}</b>・計 <b data-k="copies">${fmt(r.copies)}</b> 枚・重複 <b data-k="dupes">${fmt(r.dupes)}</b> 枚</span>
    </a>`).join('')}</div>`;
}

// ---------- カード一覧 ----------

/** カード番号の表示（番号の印刷がないカードは「番号なし」） */
export const numLabel = (c) => c.numberLabel ?? `${c.number}/${c.numberTotal}`;

/**
 * カード画像。2枚1組のカード（公式画像は2枚を並べた1枚）は、画像ファイルを加工せず、
 * 表示範囲だけをそのカードの側（左右・上下）に合わせる。
 */
function imgHtml(c, { lazy = true, full = false, alt = '' } = {}) {
  const attrs = `src="${esc(c.image)}" alt="${esc(alt)}" decoding="async" data-fallback="1"${lazy ? ' loading="lazy"' : ''}`;
  if (!c.crop || full || !c.imageSize) return `<img ${attrs}>`;
  const { w, h } = c.imageSize;
  const horiz = c.crop === 'left' || c.crop === 'right';
  const ar = horiz ? `${w / 2} / ${h}` : `${w} / ${h / 2}`;
  return `<span class="crop crop-${c.crop}" style="aspect-ratio:${ar}"><img ${attrs}></span>`;
}

/** レアリティの区分（代替表示の色分け） */
function rarityGroup(r) {
  if (['RR'].includes(r)) return 'rr';
  if (['AR', 'SR'].includes(r)) return 'ar';
  if (['SAR', 'UR', 'MUR', 'FUR', 'RGB'].includes(r)) return 'sar';
  return 'base';
}

/** 画像がないときの代替表示（カードの形：番号・名前・レアリティ） */
function faceHtml(c, big = false) {
  return `<span class="face face-${rarityGroup(c.rarity)}${big ? ' big' : ''}" aria-hidden="${big ? 'false' : 'true'}">
    ${big ? `<span class="fnum">${esc(numLabel(c))}</span>` : (c.kind ? `<span class="fkind">${esc(c.kind)}</span>` : '')}
    <span class="fname">${esc(c.name)}</span>
    ${c.variant ? `<span class="fvar">${esc(c.variant)}</span>` : ''}
    <span class="frar">${esc(c.rarity === 'なし' ? 'レアリティ表記なし' : c.rarity)}</span>
    ${c.official === false ? '<span class="fflag">公式未掲載</span>' : ''}
  </span>`;
}

/** 画像の読み込みに失敗したら代替表示に切り替える（通信エラー・削除など） */
/** パッケージ画像がないときの代替表示 */
function pkgFaceHtml(s) {
  return `<span class="pkgface pkg-${esc(s.code)}" aria-hidden="true"><span class="pcode">${esc(s.code)}</span><span class="pname">${esc(s.name)}</span></span>`;
}

document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.pkg) {
    const s = catalog?.series.find((x) => x.code === img.dataset.pkg);
    if (s) img.outerHTML = pkgFaceHtml(s);
    return;
  }
  if (img.dataset.fallback !== '1') return;
  const id = img.closest('[data-id]')?.dataset.id ?? $viewer.dataset.id;
  const c = id && catalog?.byId.get(id);
  if (!c) return;
  const box = img.closest('.crop') ?? img;
  const wrap = box.parentElement;
  box.outerHTML = faceHtml(c, wrap?.classList.contains('vimgwrap'));
}, true);

/** 所持枚数の操作部品（－ 3枚 ＋）。cls：一覧は qty、拡大表示は qty vqty */
function qtyHtml(c, cls = 'qty') {
  const n = countOf(state, c.id);
  const label = `${numLabel(c)} ${c.name}`;
  return `<div class="${cls}${n ? ' on' : ''}" role="group" aria-label="${esc(label)} の所持枚数">
    <button type="button" class="qbtn" data-act="dec" aria-label="${esc(label)} を1枚減らす"${n === 0 ? ' disabled' : ''}>－</button>
    <button type="button" class="qnum" data-act="edit" aria-label="所持枚数 ${n}枚（タップで数字を入力）"><b>${n}</b>枚</button>
    <button type="button" class="qbtn" data-act="inc" aria-label="${esc(label)} を1枚増やす"${n >= MAX_COUNT ? ' disabled' : ''}>＋</button>
  </div>`;
}

function cellHtml(c) {
  const n = countOf(state, c.id);
  const label = `${numLabel(c)} ${c.name}（${c.rarity}）`;
  return `<div class="cell${n ? ' owned' : ''}${n > 1 ? ' dupe' : ''}${c.official === false ? ' unofficial' : ''}" data-id="${esc(c.id)}">
    <button type="button" class="zoom" data-act="zoom" aria-label="${esc(label)} を拡大表示">
      <div class="img">${c.image ? imgHtml(c) : faceHtml(c)}
        <span class="badge" aria-hidden="true">✓</span></div>
    </button>
    <div class="meta"><span>${listSeries?.code === ALL ? `${esc(c.series)} ` : ''}${esc(numLabel(c))}</span><span class="rar">${esc(c.rarity)}</span></div>
    <div class="cname" title="${esc(c.name)}">${esc(c.name)}</div>
    ${qtyHtml(c)}
  </div>`;
}

/** 枚数を変えたカードだけを書き換える（一覧を作り直さないので、スクロール位置はそのまま） */
function updateCell(id) {
  const el = $main.querySelector(`.cell[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  const n = countOf(state, id);
  el.classList.toggle('owned', n > 0);
  el.classList.toggle('dupe', n > 1);
  el.querySelector('.qty').outerHTML = qtyHtml(catalog.byId.get(id));
}

function listHeadHtml(st) {
  return `<span class="count"><span data-test="owned">${st.owned}</span> / ${st.total}<span class="r" data-test="rate">${pct(st.rate)}%</span></span>
      <div class="bar" role="progressbar" aria-label="達成率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${st.rate}"><span style="width:${st.rate}%"></span></div>
      <span class="lsub">未所持 <b data-test="missing">${st.missing}</b>・計 <b data-test="copies">${fmt(st.copies)}</b> 枚・重複 <b data-test="dupes">${fmt(st.dupes)}</b> 枚</span>`;
}

function updateListHead() {
  const head = $main.querySelector('.listhead');
  if (!head || !listSeries) return;
  head.innerHTML = listHeadHtml(seriesStats(state, listSeries));
  const rt = $main.querySelector('.rlist');
  if (rt) rt.outerHTML = rarityTableHtml(listSeries.code);
}

/** 表示中のカード一覧（シリーズ または 全シリーズ） */
let listSeries = null;

function renderList(code) {
  const series = scopeSeries(code);
  listSeries = series;
  const f = (filters[code] ??= { own: 'all', rarity: '', q: '' });
  $title.textContent = code === ALL ? '全シリーズのカード' : `${series.name}（${series.code}）`;
  $back.classList.remove('hidden');
  const rarities = raritiesOf(series.cards, catalog.rarityOrder ?? []);
  if (f.rarity && !rarities.includes(f.rarity)) f.rarity = '';
  $main.innerHTML = `
    <div class="listhead">${listHeadHtml(seriesStats(state, series))}</div>
    <details class="rdetails"><summary>レアリティ別の集計</summary>${rarityTableHtml(code)}</details>
    <div class="controls">
      <div class="seg" role="group" aria-label="表示するカード">
        <button type="button" data-own="all" aria-pressed="${f.own === 'all'}">すべて</button>
        <button type="button" data-own="owned" aria-pressed="${f.own === 'owned'}">所持済み</button>
        <button type="button" data-own="missing" aria-pressed="${f.own === 'missing'}">未所持</button>
        <button type="button" data-own="dupes" aria-pressed="${f.own === 'dupes'}">重複あり</button>
      </div>
      <div class="row2">
        <select id="rarity" aria-label="レアリティで絞り込み">
          <option value="">全レアリティ</option>
          ${rarities.map((r) => `<option value="${esc(r)}"${f.rarity === r ? ' selected' : ''}>${esc(rarityLabel(r))}（${series.cards.filter((c) => c.rarity === r).length}）</option>`).join('')}
        </select>
        <input id="q" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="カード名・番号で検索" aria-label="カード名・番号で検索" value="${esc(f.q)}">
      </div>
    </div>
    <p class="resultinfo" id="resultinfo"></p>
    <div class="grid" id="grid"></div>
  `;
  const $grid = $main.querySelector('#grid');
  const $info = $main.querySelector('#resultinfo');
  const draw = () => {
    const list = filterCards(series.cards, state, f);
    viewerList = list.map((c) => c.id);
    $info.textContent = `${list.length} 種類を表示中（全 ${series.cards.length} 種類）`;
    $grid.innerHTML = list.length ? list.map(cellHtml).join('') : '<p class="empty">該当するカードはありません</p>';
  };
  draw();

  $main.querySelectorAll('.controls .seg button').forEach((b) => b.addEventListener('click', () => {
    f.own = b.dataset.own;
    $main.querySelectorAll('.controls .seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  $main.querySelector('#rarity').addEventListener('change', (e) => { f.rarity = e.target.value; draw(); });
  $main.querySelector('#q').addEventListener('input', (e) => { f.q = e.target.value; draw(); });

  $grid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.cell').dataset.id;
    // 枚数を変えたカードが絞り込みの条件から外れても、誤操作に気づけるようその場に残す（一覧は作り直さない）
    if (btn.dataset.act === 'zoom') openViewer(id);
    else countAction(id, btn.dataset.act);
  });
}

/** －・＋・数字の入力 */
async function countAction(id, act) {
  const n = countOf(state, id);
  if (act === 'inc') applyCount(id, Math.min(MAX_COUNT, n + 1));
  else if (act === 'dec') applyCount(id, Math.max(0, n - 1));
  else if (act === 'edit') {
    const v = await countDialog(catalog.byId.get(id));
    if (v !== null) applyCount(id, v);
  }
}

function applyCount(id, n) {
  if (n === countOf(state, id)) return;
  try {
    state = setCount(state, id, n);
  } catch (err) {
    toast(err.message, true); // 不正な値は保存しない
    return;
  }
  updateCell(id);
  updateListHead();
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  persist();
}

/** 枚数を数字で入力する画面。0〜9999 の整数だけ受け付ける（決定するまで保存データは変えない） */
function countDialog(c) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<form method="dialog" class="dlg" novalidate><h2>所持枚数を入力</h2>
      <p class="note">${esc(numLabel(c))} ${esc(c.name)}（${esc(c.rarity)}）</p>
      <label class="countin"><input type="text" id="countinput" inputmode="numeric" pattern="[0-9]*" autocomplete="off" maxlength="5" value="${countOf(state, c.id)}" aria-label="所持枚数"> 枚</label>
      <p class="warn hidden" id="counterr" role="alert"></p>
      <p class="note">0〜${MAX_COUNT} の整数（0枚で未所持）</p>
      <div class="btns"><button class="btn" value="cancel">キャンセル</button><button class="btn primary" value="ok">決定</button></div></form>`;
    const $in = dlg.querySelector('#countinput');
    const $err = dlg.querySelector('#counterr');
    let result = null;
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      if (e.submitter?.value === 'cancel') { dlg.close(); return; }
      const v = parseCount($in.value);
      if (v === null) {
        $err.textContent = `「${$in.value.slice(0, 10)}」は登録できません。0〜${MAX_COUNT} の整数を入力してください（マイナス・小数は不可）。`;
        $err.classList.remove('hidden');
        $in.focus();
        return;
      }
      result = v;
      dlg.close();
    });
    dlg.addEventListener('close', () => { resolve(result); dlg.remove(); }, { once: true });
    document.body.appendChild(dlg);
    dlg.showModal();
    $in.focus({ preventScroll: true });
    $in.select();
  });
}

// ---------- 拡大表示 ----------

function openViewer(id) {
  viewerIndex = viewerList.indexOf(id);
  drawViewer(id);
  if (!$viewer.open) $viewer.showModal();
}

let viewerFull = false;
function drawViewer(id, full = false) {
  viewerFull = full;
  const c = catalog.byId.get(id);
  const series = catalog.series.find((s) => s.code === c.series);
  $viewer.innerHTML = `<div class="vbody">
    <button type="button" class="vclose" data-v="close" aria-label="閉じる">×</button>
    <div class="vimgwrap${c.image && c.crop && !full ? ` vcrop-${c.crop}` : ''}${full ? ' vfull' : ''}">${c.image ? imgHtml(c, { lazy: false, full, alt: c.name }) : faceHtml(c, true)}</div>
    ${c.image && c.crop ? `<button type="button" class="btn vpair" data-v="${full ? 'half' : 'full'}">${full ? `このカード（${esc(numLabel(c))}）だけを表示` : '2枚1組の全体を表示'}</button>` : ''}
    <div class="vinfo">
      <div class="t"><b>${esc(c.name)}</b><span>${esc(series.code)} ${esc(numLabel(c))}・${esc(c.rarity)}${c.variant ? `・${esc(c.variant)}` : ''}</span></div>
      ${qtyHtml(c, 'qty vqty')}
    </div>
    ${c.official === false
      ? `<p class="vnote"><b>公式未掲載のカード</b>：${esc(c.note ?? '')}<br>${(c.sources ?? []).map((u) => /^https:\/\//.test(u) ? `<a href="${esc(u.split(' ')[0])}" target="_blank" rel="noopener noreferrer">${esc(new URL(u.split(' ')[0]).hostname)}</a>` : '').join('・')}${c.image && c.imageSource ? `<br>画像の出典：${esc(c.imageSource)}` : ''}</p>`
      : (/^https:\/\/www\.pokemon-card\.com\/card-search\//.test(c.officialUrl ?? '') ? `<p class="vnote"><a href="${esc(c.officialUrl)}" target="_blank" rel="noopener noreferrer">公式サイトのカード詳細を見る</a></p>` : '')}
    <div class="vnav">
      <button type="button" class="btn" data-v="prev" ${viewerIndex <= 0 ? 'disabled' : ''}>‹ 前</button>
      <button type="button" class="btn" data-v="next" ${viewerIndex < 0 || viewerIndex >= viewerList.length - 1 ? 'disabled' : ''}>次 ›</button>
    </div>
  </div>`;
  $viewer.dataset.id = id;
}

$viewer.addEventListener('click', (e) => {
  if (e.target === $viewer) { $viewer.close(); return; } // 背景タップで閉じる
  const id = $viewer.dataset.id;
  const q = e.target.closest('button[data-act]');
  if (q) { countAction(id, q.dataset.act); return; }
  const b = e.target.closest('[data-v]');
  if (!b) return;
  if (b.dataset.v === 'close') $viewer.close();
  else if (b.dataset.v === 'full') drawViewer(id, true);
  else if (b.dataset.v === 'half') drawViewer(id, false);
  else if (b.dataset.v === 'prev' && viewerIndex > 0) { viewerIndex--; drawViewer(viewerList[viewerIndex]); }
  else if (b.dataset.v === 'next' && viewerIndex < viewerList.length - 1) { viewerIndex++; drawViewer(viewerList[viewerIndex]); }
});

// ---------- 確認ダイアログ ----------

/**
 * 確認画面。毎回新しい dialog を作る（同じ要素を使い回すと、前の画面の close イベントが遅れて届き、
 * 次の画面の答えとして扱われることがあるため）。
 */
function confirmDialog({ title, body, ok = 'OK', danger = false, cancel = true }) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<form method="dialog" class="dlg"><h2>${esc(title)}</h2>${body}
      <div class="btns">${cancel ? '<button class="btn" value="cancel">キャンセル</button>' : ''}<button class="btn ${danger ? 'danger fill' : 'primary'}" value="ok">${esc(ok)}</button></div></form>`;
    dlg.addEventListener('close', () => {
      resolve(dlg.returnValue === 'ok');
      dlg.remove();
    }, { once: true });
    document.body.appendChild(dlg);
    dlg.showModal();
  });
}

// ---------- 保存・設定 ----------

function renderSettings() {
  $title.textContent = '保存・設定';
  $back.classList.add('hidden');
  const t = totals(catalog, state);
  const imgCount = catalog.series.reduce((n, s) => n + s.cards.filter((c) => c.image).length, 0);
  const hasImages = imgCount > 0 && imageMode === 'local';
  const totalImages = rawImagePaths.series.reduce((n, s) => n + s.cards.length, 0);
  const packSection = imageMode !== 'import' ? '' : `
    <section class="panel">
      <h2>カード画像（この端末に取り込み）</h2>
      <p id="packstate" class="progress-line">${packInfo
        ? `<span class="ok">✓ 取り込み済み：${fmt(packInfo.count)} ファイル（約${(packInfo.bytes / 1024 / 1024).toFixed(0)}MB）</span>`
        : '画像はまだ取り込まれていません（カードは番号・名前で表示中）'}</p>
      <div class="bar"><span id="packbar" style="width:${packInfo ? 100 : 0}%"></span></div>
      ${isIOS() && !isStandalone() ? '<p class="warn" data-test="ios-safari-warn">iPhoneのSafariで開いています。Safariとホーム画面のアプリは保存場所が別なので、ここで画像パックを選ぶと<b>ホーム画面のアイコンだけ</b>を設定します。画像は、ホーム画面に追加したアプリの中で取り込んでください。</p>' : ''}
      <div class="btns">
        <label class="btn primary" for="packfile">${isIOS() && !isStandalone() ? '画像パックを選んでアイコンを設定' : packInfo ? '画像パックを取り込み直す' : '画像パックを取り込む'}</label>
        <input type="file" id="packfile" class="sr">
        ${packInfo ? '<button class="btn danger" id="packdelete">取り込んだ画像を削除</button>' : ''}
      </div>
      <p class="note">画像パック（.pccpack）は、カード画像 ${fmt(totalImages)} 種類とパック写真を1つにまとめたファイルです。取り込んだ画像はこの端末の中だけに保存され、通信なしで表示できます。iPhoneでは、ホーム画面に追加したアプリの中で取り込んでください（Safariとは保存場所が別です）。</p>
      <p class="note">画像は公式サイトのものです。この端末で個人的に楽しむためだけに使い、画像パックをほかの人に渡したり、公開したりしないでください。</p>
    </section>`;
  const unofficial = catalog.series.reduce((n, s) => n + s.cards.filter((c) => c.official === false).length, 0);
  $main.innerHTML = `
    <section class="panel">
      <h2>バックアップ</h2>
      <p class="note">所持枚数はこの端末のブラウザ内に自動保存されます（端末間の同期はありません）。iPhoneでは、Safariで開いたページとホーム画面のアプリは保存場所が別です。定期的にバックアップを保存してください。</p>
      <div class="btns">
        <button class="btn primary" id="export">バックアップを保存（JSON）</button>
        <label class="btn" for="importfile">バックアップから復元</label>
        <input type="file" id="importfile" accept="application/json,.json" class="sr">
      </div>
      <p class="note">復元は、所持枚数のバックアップ（Ver.1.6.0以降）と、所持チェックだけの旧バックアップ（Ver.1.5.1まで。所持＝1枚として読み込み）のどちらにも対応しています。</p>
      ${v1Saved ? `<p class="note" data-test="v1saved">枚数管理への移行前のデータ（${esc(new Date(v1Saved.at).toLocaleString('ja-JP'))}に移行）を、この端末に控えとして残しています。</p>
      <div class="btns"><button class="btn" id="exportv1">移行前のデータを書き出す</button></div>` : ''}
    </section>
    ${packSection}
    <section class="panel">
      <h2>ホーム画面のアイコン（この端末だけ）</h2>
      <div class="iconrow"><img id="iconpreview" src="${esc(customIcon?.['apple-touch-icon'] ?? 'icons/apple-touch-icon.png')}" alt="現在のアイコン" width="72" height="72"><p id="iconstate" class="progress-line">${customIcon ? '<span class="ok">✓ 自分で設定したアイコンを使用中</span>' : '標準のアイコンを使用中'}</p></div>
      <div class="btns">
        <label class="btn primary" for="iconfile">画像を選んでアイコンにする</label>
        <input type="file" id="iconfile" accept="image/*" class="sr">
        ${customIcon ? '<button class="btn" id="iconreset">標準のアイコンに戻す</button>' : ''}
      </div>
      <p class="note">選んだ画像はこの端末の中だけに保存され、サーバーには送りません（ほかの人の端末や公開中のアイコンは変わりません）。設定したあとで「ホーム画面に追加」すると、このアイコンになります。</p>
      <p class="note">すでにホーム画面に追加している場合、アイコンを変えるには、いったんホーム画面から削除して追加し直す必要があります。<b>iPhoneでは、ホーム画面のアプリを削除すると、その中の所持チェックと取り込んだ画像も消えます。</b>先に「バックアップを保存」し、追加し直したあとで復元と画像パックの取り込みをしてください。iPhoneでは、Safariで開いた画面でアイコンを設定してから「ホーム画面に追加」します。</p>
    </section>
    <section class="panel">
      <h2>オフライン表示</h2>
      <p id="swstate" class="progress-line">確認中…</p>
      ${hasImages ? `<p id="imgstate" class="progress-line">カード画像：確認中…</p>
      <div class="bar"><span id="imgbar" style="width:0%"></span></div>` : ''}
      <div class="btns">
        ${hasImages ? '<button class="btn primary" id="cacheimgs">カード画像をオフライン保存</button>' : ''}
        <button class="btn" id="update">最新版を確認・キャッシュ更新</button>
      </div>
      <p class="note">${hasImages ? `画像を保存すると約${esc(catalog.imageTotalMB ?? '?')}MBを使います。` : ''}所持データはキャッシュとは別に保存しているため、キャッシュ更新では消えません。</p>
    </section>
    <section class="panel">
      <h2>カード画像について</h2>
      ${imageMode === 'local'
        ? '<p class="note">カード画像はポケモンカードゲーム公式ホームページのものです。個人で楽しむためだけに使い、公開・配布はしないでください。</p>'
        : '<p class="note">公式サイトの利用条件（コピー・複製・配布や、他のインターネット上での利用を禁止）に従い、このWebサイトからは画像を配信していません。画像パックを取り込んだ端末では、端末の中の画像で表示します。取り込んでいない端末では、番号・名前・レアリティで表示し、拡大表示の「公式サイトのカード詳細を見る」から公式サイトで画像を確認できます。</p>'}
      ${catalog.series.some((s) => s.cards.some((c) => c.official === false)) ? '<p class="note">「公式未掲載」のカードは公式の画像がないため、画像パックにも含まれていません。</p>' : ''}
      ${unofficial ? `<p class="note">「公式未掲載」のカード（${unofficial} 種類）は、公式サイトにまだ掲載がなく、複数の情報サイト・販売店の掲載が一致したものです。公式に掲載されたら公式の情報に置き換えます。</p>` : ''}
    </section>
    <section class="panel">
      <h2>所持データの全解除</h2>
      <p class="note">現在 ${fmt(t.owned)} 種類（計 ${fmt(t.copies)} 枚）を所持済みにしています。解除の前の状態は端末内に5件まで控えを残します。</p>
      <div class="btns"><button class="btn danger" id="clear" ${t.owned ? '' : 'disabled'}>すべての所持枚数を0にする</button></div>
    </section>
    <section class="panel">
      <h2>このアプリについて</h2>
      <dl class="kv">
        <dt>アプリ</dt><dd>Ver.${APP_VERSION}</dd>
        <dt>カードデータ</dt><dd>${esc(catalog.dataVersion)}（確認日 ${esc(catalog.checkedAt)}）</dd>
        <dt>カード数</dt><dd>${fmt(t.total)} 種類（画像 ${fmt(imgCount)} 枚）</dd>
      </dl>
      <table class="src" style="margin-top:10px">
        <tr><th>シリーズ</th><th>種類数</th><th>画像</th></tr>
        ${catalog.series.map((s) => `<tr><td>${esc(s.code)} ${esc(s.name)}</td><td>${s.cards.length}</td><td>${s.cards.filter((c) => c.image).length}</td></tr>`).join('')}
      </table>
      <p class="note">カード情報の出典：ポケモンカードゲーム公式ホームページ（${esc(catalog.source)}）ほか。ポケモンカードゲームの著作権は(株)ポケモン・(株)クリーチャーズ・(株)ゲームフリーク・任天堂に帰属します。このアプリは個人が作成した非公式のチェックリストで、権利者とは関係ありません。所持データはこの端末の中だけに保存され、ほかの人や作者には送信されません。</p>
    </section>
  `;
  $main.querySelector('#export').addEventListener('click', doExport);
  $main.querySelector('#exportv1')?.addEventListener('click', doExportV1);
  $main.querySelector('#importfile').addEventListener('change', doImport);
  $main.querySelector('#clear').addEventListener('click', doClear);
  $main.querySelector('#cacheimgs')?.addEventListener('click', cacheAllImages);
  $main.querySelector('#packfile')?.addEventListener('change', importPack);
  $main.querySelector('#packdelete')?.addEventListener('click', deletePack);
  $main.querySelector('#iconfile')?.addEventListener('change', pickIcon);
  $main.querySelector('#iconreset')?.addEventListener('click', resetIcon);
  $main.querySelector('#update').addEventListener('click', doUpdate);
  refreshOfflineState();
}

function allImageUrls() {
  const urls = [];
  for (const s of catalog.series) {
    if (s.package) urls.push(s.package);
    for (const c of s.cards) if (c.image) urls.push(c.image);
  }
  return urls;
}

async function refreshOfflineState() {
  const $sw = document.getElementById('swstate');
  const $img = document.getElementById('imgstate');
  const $bar = document.getElementById('imgbar');
  if (!$sw) return;
  if (!('serviceWorker' in navigator) || !('caches' in window)) {
    $sw.innerHTML = '<span class="warn">このブラウザではオフライン表示を使えません（HTTPSまたはlocalhostで開いてください）。</span>';
    if ($img) $img.textContent = '';
    return;
  }
  const reg = await navigator.serviceWorker.getRegistration();
  const appCache = (await caches.keys()).find((k) => k.startsWith('pcc-app-'));
  $sw.innerHTML = reg?.active && appCache
    ? `<span class="ok">✓ アプリ本体：オフライン保存済み</span>（${esc(appCache.replace('pcc-app-', ''))}）`
    : 'アプリ本体：オフライン保存の準備中（一度再読み込みすると完了します）';
  if (!$img) return;
  const urls = allImageUrls();
  const cache = await caches.open(IMAGE_CACHE);
  let n = 0;
  for (const u of urls) if (await cache.match(new URL(u, location.href).href)) n++;
  const rate = urls.length ? Math.floor((n / urls.length) * 1000) / 10 : 0;
  $img.innerHTML = n === urls.length ? `<span class="ok">✓ カード画像：すべてオフライン保存済み（${n} / ${urls.length}）</span>` : `カード画像：${n} / ${urls.length} 枚をオフライン保存済み（${rate}%）`;
  $bar.style.width = `${rate}%`;
}

async function cacheAllImages(e) {
  const btn = e.currentTarget;
  if (!('caches' in window)) return;
  btn.disabled = true;
  const urls = allImageUrls();
  const cache = await caches.open(IMAGE_CACHE);
  const $img = document.getElementById('imgstate');
  const $bar = document.getElementById('imgbar');
  let done = 0, failed = 0;
  const queue = [...urls];
  const worker = async () => {
    while (queue.length) {
      const u = new URL(queue.shift(), location.href).href;
      try {
        if (!(await cache.match(u))) {
          const res = await fetch(u, { cache: 'no-cache' });
          if (!res.ok) throw new Error(res.status);
          await cache.put(u, res);
        }
      } catch {
        failed++;
      }
      done++;
      if ($img.isConnected) {
        $img.textContent = `カード画像を保存中… ${done} / ${urls.length}`;
        $bar.style.width = `${(done / urls.length) * 100}%`;
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  btn.disabled = false;
  toast(failed ? `${failed} 枚を保存できませんでした（通信を確認してください）` : 'カード画像をオフライン保存しました', failed > 0);
  refreshOfflineState();
}

async function doUpdate() {
  if (!navigator.onLine) { toast('オフラインのため確認できません', true); return; }
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) await reg.update().catch(() => {});
  // アプリ本体のキャッシュを最新に入れ替える（所持データ・画像キャッシュは消さない）
  for (const k of await caches.keys()) if (k.startsWith('pcc-app-')) await caches.delete(k);
  reg?.active?.postMessage({ type: 'recache' });
  toast('最新版を読み込みます');
  setTimeout(() => location.reload(), 600);
}

function download(json, name) {
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function stampOf(d = new Date()) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}

function doExport() {
  download(exportBackup(state, catalog), `pokeca-collection-backup-${stampOf()}.json`);
  toast('バックアップを保存しました');
}

/** 移行前のデータ（旧形式）を、旧形式のバックアップとして書き出す（このアプリの「バックアップから復元」で読める） */
function doExportV1() {
  const raw = v1Saved?.state;
  const owned = raw?.owned && typeof raw.owned === 'object' ? Object.keys(raw.owned).filter((k) => raw.owned[k] === true).sort() : [];
  const json = JSON.stringify({ app: 'pokemon-card-collection', version: 1, exportedAt: v1Saved?.at ?? null, note: '枚数管理（Ver.1.6.0）へ移行する前のデータ', owned }, null, 1);
  download(json, `pokeca-collection-before-v1.6.0-${stampOf(new Date(v1Saved?.at ?? Date.now()))}.json`);
  toast('移行前のデータを書き出しました');
}

async function doImport(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let parsed;
  try {
    parsed = parseBackup(await file.text(), catalog);
  } catch (err) {
    await confirmDialog({ title: '復元できません', body: `<p class="warn">${esc(err.message)}</p><p class="note">現在の所持データは変更していません。</p>`, ok: '閉じる', cancel: false });
    return;
  }
  const cur = totals(catalog, state);
  const ok = await confirmDialog({
    title: 'バックアップから復元しますか？',
    body: `<p>ファイル：${esc(file.name)}${parsed.exportedAt ? `<br>作成日時：${esc(new Date(parsed.exportedAt).toLocaleString('ja-JP'))}` : ''}</p>
      <p>形式：${parsed.format === 1 ? '<b data-test="fmt">旧形式（所持チェックのみ）</b>…所持のカードは1枚として読み込みます' : '<b data-test="fmt">所持枚数つき</b>'}</p>
      <p>所持済み：<b>${parsed.knownCount}</b> 種類・計 <b>${parsed.copies}</b> 枚（重複 ${parsed.dupes} 枚）${parsed.unknownCount ? `<br>ほかに現在の一覧にないカード ${parsed.unknownCount} 件（集計対象外として保持）` : ''}</p>
      <p class="warn">現在の所持データ（${cur.owned} 種類・計 ${cur.copies} 枚）は、このバックアップの内容に置き換わります。</p>`,
    ok: '復元する',
    danger: true,
  });
  if (!ok) return;
  await store.keepHistory(state, 'restore');
  state = { ...parsed.state, updatedAt: state.updatedAt };
  await persist();
  toast('バックアップから復元しました');
  renderSettings();
}

async function doClear() {
  const t = totals(catalog, state);
  const ok = await confirmDialog({
    title: 'すべての所持データを解除しますか？',
    body: `<p>${t.owned} 種類（計 ${t.copies} 枚）の所持枚数がすべて0枚（未所持）になります。</p><p class="note">先にバックアップを保存しておくことをおすすめします。</p>`,
    ok: 'すべて解除',
    danger: true,
  });
  if (!ok) return;
  await store.keepHistory(state, 'clear');
  state = clearOwned(state, catalog);
  await persist();
  toast('所持データをすべて解除しました');
  renderSettings();
}

// ---------- Service Worker ----------

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(() => {
    if (location.hash === '#/settings') setTimeout(refreshOfflineState, 1500);
  }).catch(() => {});
}

// テスト用に公開
window.__pcc = { get state() { return state; }, get catalog() { return catalog; }, saved: () => saveChain };

boot();
