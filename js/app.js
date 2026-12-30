// ポケモンカードコレクション — 画面の処理
import {
  Store, emptyState, prepareCatalog, totals, seriesStats, countOf, setCount, parseCount, clearOwned,
  filterCards, raritiesOf, rarityStats, allCards, exportBackup, parseBackup, orphanIds, MAX_COUNT,
  priceInfo, priceHistory, valueStats, sortCards, parsePrice, addPrice, removePrice, parseFeed,
  decryptFeed, normalizePassphrase,
  withSession, sessionDelta, sessionStats, sessionItems, endSession, historySeries, statsOf,
  collectionCatalog, canAddToCollection, addSeriesToCollection, compareSeriesCode, normalize,
  isWanted, setWant, applyCounts, wantCards, wantStats, sortWants,
  prepareBoxes, emptyBoxes, filterBoxes, sortBoxes, boxStats, totalAssets, BOX_ID_RE,
  boxImagePath, sniffImageType,
  preparePsa, emptyPsa, filterPsa, sortPsa, psaStats, parsePsaFeed, psaImagePath, psaRefPath, PSA_ID_RE, PSA_BANDS,
} from './core.js';
import {
  DRIVE_KINDS, driveConfig, driveState, tokenValid, isConnected, startAuth, handleAuthRedirect, disconnect, listPacks, packStatus,
  syncPack, recordSync, pickPacks, forgetDriveSync, DriveAuthError, DriveNetError,
} from './drive.js';

export const APP_VERSION = '2.2.1';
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
/** 図鑑（全シリーズ）。catalog はそのうちコレクションの対象シリーズだけ */
let fullCatalog = null;
/** コレクションの対象シリーズを、保存データ（図鑑から追加したシリーズ）に合わせて作り直す */
function refreshCatalog() {
  catalog = collectionCatalog(fullCatalog, state.collectionAdds ?? []);
}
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
  for (const s of fullCatalog.series) {
    s.package = null;
    for (const c of s.cards) c.image = null;
  }
  for (const b of boxCatalog?.boxes ?? []) b.image = null;
  for (const c of psaCatalog?.cards ?? []) { c.image = null; c.refImage = null; }
}

/** この端末に取り込み済みの画像の場所（画像パックを取り込んだ画像キャッシュの中身） */
async function cachedImagePaths() {
  const set = new Set();
  try {
    const base = new URL('./', location.href).href;
    for (const req of await (await caches.open(IMAGE_CACHE)).keys()) if (req.url.startsWith(base)) set.add(req.url.slice(base.length));
  } catch {}
  return set;
}

/** 取り込み済みの画像だけを表示する（新しいシリーズを追加したときなど、未取り込みの画像は代替表示にする） */
async function stripMissingImages() {
  const have = await cachedImagePaths();
  let missing = 0;
  for (const s of fullCatalog.series) {
    if (s.package && !have.has(s.package)) s.package = null;
    for (const c of s.cards) if (c.image && !have.has(c.image)) { c.image = null; missing++; }
  }
  for (const b of boxCatalog?.boxes ?? []) if (b.image && !have.has(b.image)) b.image = null; // BOX写真（未取り込みは「画像未取得」）
  for (const c of psaCatalog?.cards ?? []) {
    if (c.image && !have.has(c.image)) c.image = null; // PSA10（未取り込みは「画像未取得」）
    if (c.refImage && !have.has(c.refImage)) c.refImage = null;
  }
  return missing;
}

/** カードデータに載っている画像の場所（取り込んでよいファイルの一覧） */
function knownImagePaths() {
  const set = new Map();
  for (const s of rawImagePaths.series) {
    if (s.package) set.set(s.package, true);
    for (const p of s.cards) set.set(p, true);
  }
  for (const p of boxRawImages.values()) set.set(p, true);
  for (const p of psaRawImages.values()) set.set(p, true);
  for (const p of psaRefImages.values()) set.set(p, true);
  return set;
}
let rawImagePaths = { series: [] };
/** BOX写真の置き場所（商品ID → images/boxes/〜）。取り込み済みかどうかに関係なく、データにあるもの */
let boxRawImages = new Map();

/**
 * 画像パックの見出しの検査（ファイルから取り込む・Google Drive から取り込む の両方で同じ条件）。
 * アプリが知っている画像の場所・画像の形式・ファイルの範囲を確かめ、1つでも違えば画像パック全体を拒否する
 */
function validatePackHeader(h, base, size) {
  if (h.app !== 'pokemon-card-collection' || h.format !== 1 || !Array.isArray(h.files)) throw new Error('このアプリの画像パックではありません。');
  const known = knownImagePaths();
  const images = [], icons = [];
  for (const f of h.files) {
    const icon = typeof f.path === 'string' && PACK_ICON_RE.exec(f.path);
    const okPath = icon ? f.type === 'image/png' : typeof f.path === 'string' && known.has(f.path);
    if (!okPath || !/^image\/(jpeg|png|webp)$/.test(f.type) || !(f.size > 0) || !(f.offset >= 0) || base + f.offset + f.size > size) {
      throw new Error(`画像パックの中身が正しくありません（${String(f.path).slice(0, 40)}）。`);
    }
    (icon ? icons : images).push(icon ? { ...f, name: icon[1] } : f);
  }
  return { images, icons };
}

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
  const base = 12 + len;
  const { images, icons } = validatePackHeader(h, base, file.size);
  // BOX写真（Ver.2.0.4）：中身の先頭を読み、見出しの形式と一致しない（画像でない・形式が違う）ものは拒否する。
  // 件数が多いカード画像集は従来どおり（読み込みに時間をかけない）
  for (const f of images) {
    if (!f.path.startsWith('images/boxes/') && !f.path.startsWith('images/psa10/')) continue;
    const head = new Uint8Array(await file.slice(base + f.offset, base + f.offset + 12).arrayBuffer());
    if (sniffImageType(head) !== f.type) throw new Error(`画像パックの中身が正しくありません（${String(f.path).slice(0, 40)}：画像の形式が違います）。`);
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
      <li>ホーム画面の<b>「ポケカコレ」</b>を開き、「保存・設定」→<b>「画像をまとめて取り込む」</b>で同じファイル（${esc(file.name)}）を選ぶ。</li>
      ${owned ? '<li>アプリの中で<b>「バックアップから復元」</b>を選び、保存したバックアップを読み込む。</li>' : ''}
      </ol>
      <p class="note">すでにホーム画面に追加している場合は、アイコンを変えるために一度削除して追加し直します。削除するとアプリの中の所持チェックと画像も消えるので、先にアプリの中でもバックアップを保存してください。</p>`,
    ok: owned ? 'バックアップを保存' : 'わかりました',
    cancel: !!owned,
  });
  if (step && owned) doExport();
  if ($main.querySelector('#packfile')) renderSettings();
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
      <p>画像 <b>${h.images.length}</b> 枚（約${mb}MB）をこの端末に保存します。${h.partial ? '<span data-test="packpartial">（追加分の画像パック：取り込み済みの画像はそのまま残します）</span>' : ''}</p>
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
    // 追加分の画像パック（partial）は、取り込み済みの画像に足す。数は端末に実際にある画像で数える
    const known = knownImagePaths();
    const have = await cachedImagePaths();
    const count = [...have].filter((p) => known.has(p)).length;
    const add = h.partial && packInfo;
    const info = { createdAt: h.createdAt, dataVersion: h.dataVersion, count, icons: h.icons.length > 0 || !!(add && packInfo.icons), bytes: (add ? packInfo.bytes ?? 0 : 0) + file.size, importedAt: new Date().toISOString() };
    await cache.put(packInfoUrl(), new Response(JSON.stringify(info), { headers: { 'Content-Type': 'application/json' } }));
  } catch (err) {
    const quota = err?.name === 'QuotaExceededError';
    await confirmDialog({ title: '取り込みを完了できませんでした', body: `<p class="warn">${quota ? '端末の空き容量が足りません。' : esc(err?.message ?? '保存できませんでした')}（${done} / ${h.images.length} 枚まで保存）</p><p class="note">所持データは変更していません。</p>`, ok: '閉じる', cancel: false });
    return;
  }
  toast(h.icons.length ? '画像とホーム画面のアイコンを取り込みました' : '画像を取り込みました');
  setTimeout(() => location.reload(), 500);
}

// ---------- Google Drive から画像集を取り込む（Ver.2.2.0） ----------

let driveBusy = false;
let driveFiles = null; // 最後に確認した Google Drive の画像集 { kind: file }
let driveNote = null; // { cls, html }：設定画面に出す案内（再接続など）
let driveCfg = null;
let driveProg = null; // { text, pct }：取り込み中の進み具合
const KIND_LABEL = Object.fromEntries(DRIVE_KINDS.map((k) => [k.kind, k.label]));
const mbStr = (n) => `${(Number(n) / 1024 / 1024).toFixed(Number(n) < 10 * 1024 * 1024 ? 1 : 0)}MB`;
const jdt = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '－');
const RECONNECT_BTN = '<br><button class="btn primary" id="dreconnect" data-test="dreconnect">Google Driveに再接続</button>';

function driveBoxHtml() {
  if (!driveCfg) return '<p class="note">Google Drive連携：確認中…</p>';
  if (!driveCfg.ready) return '<h3 class="subh">Google Drive</h3><p class="note" data-test="drive-notready">Google Drive連携は準備中です（設定が終わると、ここから最新の画像をまとめて更新できます）。</p>';
  const s = driveState();
  const note = driveNote ? `<p class="${driveNote.cls}" data-test="drive-note" role="status">${driveNote.html}</p>` : '';
  if (!isConnected(s)) {
    return `<h3 class="subh">Google Drive</h3>
      <p>Google Driveの「${esc(driveCfg.folderName)}」の画像集から、最新の画像をまとめて取り込めます（ファイルの保存や送信は不要）。</p>${note}
      <div class="btns"><button class="btn primary wide" id="dconnect" data-test="dconnect">Google Driveに接続</button></div>
      <p class="note">Googleアカウントでログインします。このアプリが読めるのは<b>画像集だけ</b>です（ほかのファイルは見えません）。</p>
      <p class="note"><a href="privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>｜<a href="terms.html" target="_blank" rel="noopener">利用規約</a></p>`;
  }
  const dis = driveBusy ? 'disabled' : '';
  const rows = DRIVE_KINDS.map(({ kind, label }) => {
    const f = driveFiles?.[kind];
    const was = s.files?.[kind];
    const st = driveFiles ? packStatus(kind, f, s) : null;
    const txt = !driveFiles ? (was?.complete ? `取り込み済み（${jdt(was.at)}）` : '－')
      : st === 'none' ? '<span class="pend">画像集なし</span>'
      : st === 'latest' ? `<span class="ok">最新</span>（${fmt(was.count ?? 0)}枚・${jdt(was.at)}）`
      : st === 'resume' ? '<span class="warnc">途中（続きから再開）</span>'
      : st === 'new' ? '<span class="warnc">未取り込み</span>' : '<span class="warnc">更新あり</span>';
    const meta = f ? `<small>Drive：${jdt(f.modifiedTime)}更新・${mbStr(f.size)}${f.properties?.pccCount ? `・${fmt(Number(f.properties.pccCount))}枚` : ''}</small>` : '';
    const btn = f && st !== 'latest' ? `<button class="btn small" data-dkind="${kind}" ${dis}>更新</button>` : '';
    return `<li data-dk="${kind}" data-st="${st ?? ''}"><span class="dv"><b>${label}</b>　${txt}${meta}</span>${btn}</li>`;
  }).join('');
  return `<h3 class="subh">Google Drive</h3>
    <p class="progress-line" data-test="dconnected"><span class="ok">✓ 接続中</span>${s.email ? `：${esc(s.email)}` : ''}</p>${note}
    <div class="btns"><button class="btn primary wide" id="dsync" data-test="dsync" ${dis}>最新の画像をまとめて更新する</button></div>
    <p id="dstate" class="progress-line" data-test="dstate">${esc(driveProg?.text ?? '')}</p>
    <div class="bar${driveProg ? '' : ' hidden'}" id="dbarw"><span id="dbar" style="width:${driveProg?.pct ?? 0}%"></span></div>
    <ul class="pkstat dlist" data-test="dlist">${rows}</ul>
    <div class="btns"><button class="btn" id="dpick" data-test="dpick" ${dis}>Google Driveから取り込む（画像集を選ぶ）</button>
      <button class="btn" id="dcheck" ${dis}>更新を確認</button>
      <button class="btn danger" id="ddisc" ${dis}>接続を解除</button></div>
    <details class="more"><summary>Google Driveについて</summary>
      <p class="note">更新されていない画像集と、この端末にある同じ画像は取得しません。通信が途切れても取り込み済みの画像は残り、もう一度押すと<b>続きから再開</b>します。取り込んだ画像は通信なしで表示できます。</p>
      <p class="note">所持枚数・ほしいカード・登録履歴・記録した価格・自分で登録した写真は変わりません（端末ごとに別々に保存）。</p>
      <p class="note">共有された画像集が表示されないときは、「Google Driveから取り込む（画像集を選ぶ）」で、共有された画像集（.pccpack）を選んでください（初回だけ）。</p>
    </details>`;
}

function renderDriveBox() {
  const el = document.getElementById('drivebox');
  if (!el) return;
  el.innerHTML = driveBoxHtml();
  bindDriveBox();
}

function bindDriveBox() {
  const el = document.getElementById('drivebox');
  if (!el) return;
  if (!driveCfg) { driveConfig().then((c) => { driveCfg = c; renderDriveBox(); refreshDriveList(); }); return; }
  el.querySelector('#dconnect')?.addEventListener('click', () => startAuth());
  el.querySelector('#dsync')?.addEventListener('click', () => runDriveSync());
  el.querySelector('#dcheck')?.addEventListener('click', () => refreshDriveList(true));
  el.querySelector('#dpick')?.addEventListener('click', drivePick);
  el.querySelector('#ddisc')?.addEventListener('click', driveDisconnect);
  el.querySelector('#dreconnect')?.addEventListener('click', () => startAuth({ pending: driveNote?.pending ?? { action: 'sync' } }));
  el.querySelectorAll('[data-dkind]').forEach((b) => b.addEventListener('click', () => runDriveSync([b.dataset.dkind])));
}

/** Google Drive の画像集の更新を確かめる（接続が有効なときだけ。通信は1回）。manual：期限切れなら再接続する */
async function refreshDriveList(manual = false) {
  if (!driveCfg?.ready || !isConnected() || driveBusy) return;
  if (!tokenValid()) {
    if (manual) return startAuth({ silent: true, pending: { action: 'check' } });
    return;
  }
  try {
    driveFiles = await listPacks();
    if (!Object.keys(driveFiles).length) driveNote = { cls: 'warn', html: 'Google Driveに、このアプリで使える画像集が見つかりません。共有された画像集を使うときは「Google Driveから取り込む（画像集を選ぶ）」で選んでください（初回だけ）。' };
  } catch (e) {
    driveNote = driveErrorNote(e);
  }
  renderDriveBox();
}

function driveErrorNote(e, done = 0, pending = { action: 'sync' }) {
  if (e instanceof DriveAuthError) return { cls: 'warn', pending, html: `<b>Google Driveへの接続の有効期限が切れました。</b>「Google Driveに再接続」を押してください。${done ? `（ここまでに取り込んだ ${fmt(done)} 枚は保存済み）` : ''}${RECONNECT_BTN}` };
  if (e instanceof DriveNetError || e?.name === 'TypeError') return { cls: 'warn', html: `<b>通信が途切れたため、取り込みを一時停止しました。</b>取り込み済みの画像${done ? `（今回 ${fmt(done)} 枚）` : ''}はそのまま残っています。通信できる場所で、もう一度「最新の画像をまとめて更新する」を押すと<b>続きから再開</b>します。` };
  if (e?.name === 'QuotaExceededError') return { cls: 'warn', html: '端末の空き容量が足りません。不要なファイルを削除してから、もう一度押してください（取り込み済みの画像はそのままです）。' };
  return { cls: 'warn', html: esc(e?.message ?? 'Google Driveから取り込めませんでした') };
}

/** Google の接続画面から戻ったあと */
async function afterDriveAuth(r) {
  driveCfg = await driveConfig();
  if (!r.ok) {
    const again = ['interaction_required', 'login_required', 'consent_required'].includes(r.error);
    driveNote = again ? { cls: 'warn', pending: r.pending, html: `<b>Google Driveに再接続してください。</b>（ログインの有効期限が切れています）${RECONNECT_BTN}` }
      : r.error === 'access_denied' ? { cls: 'warn', html: 'Google Driveへの接続が許可されませんでした。もう一度「Google Driveに接続」を押してください。' }
      : { cls: 'warn', html: 'Google Driveに接続できませんでした。もう一度お試しください。' };
    return renderDriveBox();
  }
  toast('Google Driveに接続しました');
  if (r.pending?.action === 'sync') return runDriveSync(r.pending.kinds ?? null, true);
  if (r.pending?.action === 'pick') return drivePick();
  return refreshDriveList();
}

async function driveDisconnect() {
  const ok = await confirmDialog({ title: 'Google Driveとの接続を解除しますか？', body: '<p>この端末の接続情報を削除します。<b>取り込んだ画像・所持データはそのまま残ります。</b>もう一度使うときは「Google Driveに接続」を押してください。</p>', ok: '接続を解除' });
  if (!ok) return;
  await disconnect();
  driveFiles = null;
  driveNote = null;
  driveProg = null;
  toast('Google Driveとの接続を解除しました');
  renderDriveBox();
}

async function drivePick() {
  if (!tokenValid()) return startAuth({ silent: true, pending: { action: 'pick' } });
  try {
    const ids = await pickPacks();
    if (!ids.length) return;
    toast(`${ids.length} 件の画像集を選びました`);
    await runDriveSync();
  } catch (e) {
    if (e instanceof DriveAuthError) return startAuth({ silent: true, pending: { action: 'pick' } });
    driveNote = { cls: 'warn', html: `画像集を選ぶ画面を開けませんでした（${esc(e?.message ?? '')}）。iPhoneで開けないときは、PCなどのブラウザで同じGoogleアカウントでこのアプリを開き、画像集を1回選んでください（選んだ画像集はこのiPhoneでも使えます）。` };
    renderDriveBox();
  }
}

/** 最新の画像をまとめて更新する（kinds：特定の画像集だけ）。fromAuth：接続画面から戻った直後（続けて接続画面へは行かない） */
async function runDriveSync(kinds = null, fromAuth = false) {
  if (driveBusy) return;
  driveCfg ??= await driveConfig();
  if (!driveCfg.ready) return;
  if (isIOS() && !isStandalone()) {
    driveNote = { cls: 'warn', html: 'iPhoneのSafariで開いています。画像は<b>ホーム画面に追加したアプリの中</b>で取り込んでください（Safariとホーム画面のアプリは保存場所が別です）。' };
    return renderDriveBox();
  }
  if (!tokenValid()) {
    if (fromAuth) { driveNote = driveErrorNote(new DriveAuthError('expired'), 0, { action: 'sync', kinds }); return renderDriveBox(); }
    return startAuth({ silent: true, pending: { action: 'sync', kinds } });
  }
  driveBusy = true;
  driveNote = null;
  driveProg = { text: 'Google Driveの画像集を確認中…', pct: 0 };
  renderDriveBox();
  const show = (text, pct) => {
    driveProg = { text, pct: pct ?? driveProg?.pct ?? 0 };
    const a = document.getElementById('dstate');
    if (a) a.textContent = text;
    const b = document.getElementById('dbar');
    if (b) b.style.width = `${Math.max(0, Math.min(100, driveProg.pct))}%`;
  };
  let fetched = 0, cur = null, reauth = false;
  const summary = [];
  try { await navigator.storage?.persist?.(); } catch {}
  try {
    driveFiles = await listPacks();
    const targets = (kinds ?? DRIVE_KINDS.map((k) => k.kind)).filter((k) => driveFiles[k]);
    if (!targets.length) {
      driveNote = { cls: 'warn', html: 'Google Driveに、このアプリで使える画像集が見つかりません。共有された画像集を使うときは「Google Driveから取り込む（画像集を選ぶ）」で選んでください（初回だけ）。' };
      driveProg = null;
      return;
    }
    for (const k of targets) {
      const f = driveFiles[k];
      cur = k;
      if (packStatus(k, f) === 'latest') { summary.push(`${KIND_LABEL[k]}：最新（取得なし）`); continue; }
      const prev = driveState().files?.[k];
      recordSync(k, f, false, { count: prev?.count ?? 0 });
      const r = await syncPack(k, f, {
        cacheName: IMAGE_CACHE,
        validate: (h, base, size) => validatePackHeader(h, base, size),
        cached: await cachedImagePaths(),
        onProgress: (p) => {
          if (p.phase === 'check') show(`${KIND_LABEL[k]}：この端末の画像を確認中… ${fmt(p.done)} / ${fmt(p.total)}`, 0);
          else {
            const pct = p.bytesNeed ? (p.bytes / p.bytesNeed) * 100 : 100;
            show(`${KIND_LABEL[k]}：取り込み中 ${pct.toFixed(0)}%（${fmt(p.done)} / ${fmt(p.need)} 枚・${mbStr(p.bytes)} / ${mbStr(p.bytesNeed)}）${p.skipped ? `・変更なし ${fmt(p.skipped)} 枚` : ''}`, pct);
          }
        },
      });
      fetched += r.fetched;
      recordSync(k, f, true, { count: r.total, fetched: r.fetched, createdAt: r.header.createdAt ?? null });
      summary.push(`${KIND_LABEL[k]}：${fmt(r.total)} 枚（新しく取得 ${fmt(r.fetched)} 枚・変更なし ${fmt(r.skipped)} 枚）`);
    }
    // 取り込みの記録（画面の「取り込み済み」）：数は端末に実際にある画像で数える
    const known = knownImagePaths();
    const have = await cachedImagePaths();
    const count = [...have].filter((p) => known.has(p)).length;
    const driveBytes = Object.values(driveState().files ?? {}).reduce((n, x) => n + (x.complete ? x.size ?? 0 : 0), 0);
    const info = { ...(packInfo ?? {}), createdAt: packInfo?.createdAt ?? new Date().toISOString(), dataVersion: packInfo?.dataVersion ?? null, count, icons: !!packInfo?.icons, bytes: Math.max(packInfo?.bytes ?? 0, driveBytes), importedAt: new Date().toISOString(), drive: true };
    await (await caches.open(IMAGE_CACHE)).put(packInfoUrl(), new Response(JSON.stringify(info), { headers: { 'Content-Type': 'application/json' } }));
    packInfo = info;
    driveProg = { text: `✓ 更新完了（${jdt(new Date().toISOString())}）`, pct: 100 };
    driveNote = { cls: 'progress-line', html: `<span class="ok" data-test="drive-done">✓ 更新完了</span>：新しく取得 ${fmt(fetched)} 枚<br>${summary.map(esc).join('<br>')}` };
    if (fetched) {
      toast(`Google Driveから ${fmt(fetched)} 枚の画像を取り込みました`);
      setTimeout(() => location.reload(), 1500);
    } else toast('画像はすべて最新です');
  } catch (e) {
    driveNote = driveErrorNote(e, fetched, { action: 'sync', kinds });
    if (cur) driveProg = { text: `${KIND_LABEL[cur]}：一時停止（取り込み済みの画像は残っています）`, pct: driveProg?.pct ?? 0 };
    // 取り込みの途中で接続の有効期限が切れた：自動で再接続して、続きから再開する（接続画面から戻った直後は案内を出す）
    reauth = e instanceof DriveAuthError && !fromAuth;
  } finally {
    driveBusy = false;
    renderDriveBox();
  }
  if (reauth) startAuth({ silent: true, pending: { action: 'sync', kinds } });
}

async function deletePack() {
  const ok = await confirmDialog({ title: '取り込んだ画像を削除しますか？', body: '<p>この端末に保存したカード画像・パック写真を削除します。所持データは消えません。</p>', ok: '削除する', danger: true });
  if (!ok) return;
  const cache = await caches.open(IMAGE_CACHE);
  for (const req of await cache.keys()) if (new URL(req.url).pathname.includes('/images/')) await cache.delete(req);
  forgetDriveSync();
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

// ---------- 起動 ----------

async function boot() {
  // Google Drive の接続画面から戻ってきたとき（#access_token=…）：受け取ってから画面を表示する
  let authRet = null;
  try { authRet = await handleAuthRedirect(); } catch {}
  try {
    const res = await fetch('data/cards.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`カードデータを読み込めませんでした（${res.status}）`);
    // 図鑑（全シリーズ）とコレクション（対象シリーズだけ）。カードの中身は同じもの（画像も共用）
    fullCatalog = prepareCatalog(await res.json());
    catalog = collectionCatalog(fullCatalog);
    imageMode = fullCatalog.imageMode ?? 'local';
    rawImagePaths = { series: fullCatalog.series.map((s) => ({ package: s.package, cards: s.cards.map((c) => c.image).filter(Boolean) })) };
    await loadBoxes(); // BOXの商品データ（読めなくてもカードの機能はそのまま）
    await loadUserPhotos(); // 自分で登録したBOX写真（Ver.2.0.1・この端末の中だけ）
    await loadPsa(); // PSA10 のカード一覧（Ver.2.1.0。読めなくてもカード・BOX の機能はそのまま）
    psaRawImages = new Map((psaCatalog?.cards ?? []).filter((c) => c.image).map((c) => [c.id, c.image]));
    boxRawImages = new Map((boxCatalog?.boxes ?? []).filter((b) => b.image).map((b) => [b.id, b.image]));
    if (imageMode === 'import') {
      // Ver.2.0.4：公開版では、全商品に正規の画像の置き場所（images/boxes/〈商品ID〉.jpg）を決める。
      // 画像未取得の商品も画像集から取り込めるようにするため（既存商品の画像の追加だけでは、アプリの更新が要らない）。
      // 表示するのは、この端末に実際に取り込んだ画像だけ（下の stripMissingImages で、ない画像は「画像未取得」に戻す）
      for (const b of boxCatalog?.boxes ?? []) {
        b.image = b.image ?? boxImagePath(b.id);
        boxRawImages.set(b.id, b.image);
      }
      // PSA10（Ver.2.1.0）：通常カードと同じ絵柄は通常カードの画像を共用。それ以外は images/psa10/〈ID〉.jpg
      for (const c of psaCatalog?.cards ?? []) {
        c.image = c.image ?? psaImagePath(c.id);
        psaRawImages.set(c.id, c.image);
        // 通常版参考画像：画像集に入っていれば表示（画像を足すたびにアプリを公開し直さなくてよい）
        c.refImage = c.refImage ?? psaRefPath(c.id);
        psaRefImages.set(c.id, c.refImage);
      }
      // 公開版：画像は配信しない。この端末に画像パックを取り込んだときだけ、端末内の画像を表示する
      packInfo = await readPackInfo();
      if (!packInfo) stripImages();
      else await stripMissingImages();
    }
    // 正式な画像がないときだけ、通常版参考画像を表示（「通常版参考画像」と表示する）
    for (const c of psaCatalog?.cards ?? []) if (!c.image && c.refImage) { c.image = c.refImage; c.imageRef = true; }
  } catch (e) {
    $main.innerHTML = `<div class="panel"><h2>読み込みエラー</h2><p class="warn">${esc(e.message)}</p><p class="note">所持データは変更していません。</p></div>`;
    return;
  }
  const loaded = await store.load();
  if (loaded) state = loaded.state;
  refreshCatalog();
  $save.textContent = loaded ? '保存済み' : '';
  v1Saved = await store.v1Backup();
  // 旧形式（所持・未所持）から所持枚数の形式へ移行したとき（1回だけ）
  const mg = loaded?.migration;
  if (mg) {
    if (mg.saved) setTimeout(() => toast(`所持データを枚数管理に移行しました（所持 ${mg.count} 種類 → 各1枚）`), 300);
    else setTimeout(() => toast('所持データの移行を保存できませんでした（元のデータはそのまま残しています）', true), 300);
  }
  await applyCustomIcon();
  hasPriceKey = !!(await store.loadPriceKey());
  // 最後に正常取得した公開の相場データ（端末内）。壊れていれば使わない
  try {
    const saved = await store.loadFeed();
    if (saved) feed = parseFeed(saved, catalog);
  } catch {}
  try {
    const saved = psaCatalog && (await store.loadPsaFeed());
    if (saved) psaFeed = parsePsaFeedFull(saved);
  } catch {}
  window.addEventListener('hashchange', route);
  route();
  registerSW();
  if (authRet) afterDriveAuth(authRet);
  refreshPsaFeed();
  setInterval(() => { if (navigator.onLine) refreshPsaFeed(); }, 60 * 60 * 1000);
  window.addEventListener('online', () => refreshPsaFeed());
  // 最新相場の確認：起動時と、開いている間は1時間ごと（公開の相場データの更新は1時間ごとより速くならない）
  refreshFeed();
  setInterval(() => { if (navigator.onLine) refreshFeed(); }, 60 * 60 * 1000);
  window.addEventListener('online', () => refreshFeed());
  window.addEventListener('offline', () => { if (location.hash === '' || location.hash === '#/') renderHome(); });
}

// ---------- 買取相場 ----------

/** この端末に自動更新の合言葉があるか */
let hasPriceKey = false;

/** 合言葉の初回設定：形を確かめ、実際に相場データを復号できたときだけ保存する */
async function setPriceKey() {
  const $in = document.getElementById('pricekey');
  const $err = document.getElementById('pricekeyerr');
  const fail = (m) => { $err.textContent = m; $err.classList.remove('hidden'); };
  const key = normalizePassphrase($in.value);
  if (!key) return fail('合言葉は24文字です（ハイフン・空白はあってもなくても構いません）。');
  const btn = document.getElementById('pricekeyset');
  btn.disabled = true;
  try {
    const r = await fetch(`${ENC_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status === 404 ? '相場データがまだありません。時間をおいてもう一度お試しください。' : `相場データを取得できませんでした（${r.status}）。`);
    parseFeed(await decryptFeed(await r.json(), key), catalog); // 合言葉が違えばここで止まる
    await store.savePriceKey(key);
  } catch (e) {
    btn.disabled = false;
    return fail(e.message);
  }
  hasPriceKey = true;
  toast('自動更新を設定しました');
  await refreshFeed();
  renderSettings();
}

async function clearPriceKey() {
  const ok = await confirmDialog({ title: '合言葉を削除しますか？', body: '<p>この端末では相場の自動更新が止まります。取得済みの相場・価格履歴・所持枚数はそのまま残ります。</p>', ok: '削除する', danger: true });
  if (!ok) return;
  await store.clearPriceKey();
  hasPriceKey = false;
  renderSettings();
}

/** 公開の相場データ（許諾のある取得元から取得したもの。アプリ本体とは別ファイル）。なければ null */
let feed = null;
/** 公開の相場データの確認状況：idle｜loading｜ok｜none（公開データなし）｜error */
let feedStatus = { state: 'idle', msg: '', checkedAt: null };
const FEED_URL = 'data/prices.json';
/** 暗号化した相場データ（GitHub Actions が毎日更新。合言葉がないと読めない） */
const ENC_URL = 'data/prices.enc';

/**
 * 公開の相場データを取りに行く。取得や確認に失敗しても、最後に正常取得したデータは消さない。
 * 取得日時が今のデータより古いものは使わない（古い価格を最新として表示しない）
 */
async function refreshFeed(manual = false) {
  if (feedStatus.state === 'loading') return;
  feedStatus = { state: 'loading', msg: '確認中…', checkedAt: null };
  drawFeedState();
  let next = feedStatus;
  try {
    if (!navigator.onLine) throw Object.assign(new Error('オフラインのため取得できません'), { offline: true });
    // ① 暗号化された相場データ（GitHub Actions が毎日更新）：この端末に合言葉があるときだけ復号できる
    // ② data/prices.json（PC の個人用：ローカルのサーバーだけにある）
    const got = [];
    let encMissing = false;
    const key = await store.loadPriceKey();
    if (key) {
      const r = await fetch(`${ENC_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.status === 404) encMissing = true;
      else if (!r.ok) throw new Error(`相場データを取得できませんでした（${r.status}）`);
      else got.push(parseFeed(await decryptFeed(await r.json(), key), catalog));
    }
    const res = await fetch(`${FEED_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) got.push(parseFeed(await res.json(), catalog));
    else if (res.status !== 404) throw new Error(`相場データを取得できませんでした（${res.status}）`);
    if (!got.length) {
      next = { state: 'none', msg: key ? (encMissing ? '自動更新の相場データがまだありません' : '相場データがありません') : '自動更新の合言葉がこの端末に設定されていません', checkedAt: new Date().toISOString() };
    } else {
      const f = got.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt)).at(-1);
      // 新しいデータだけ使う。同じ記録日でも取得し直した（checkedAt が新しい）ものは入れ替える（価格が後から載ったカードも反映）
      if (!feed || f.fetchedAt > feed.fetchedAt || (f.fetchedAt === feed.fetchedAt && (f.checkedAt ?? '') > (feed.checkedAt ?? ''))) {
        feed = f;
        await store.saveFeed(f);
        redrawPrices();
      }
      next = { state: 'ok', msg: '', checkedAt: new Date().toISOString() };
    }
  } catch (e) {
    next = { state: 'error', msg: e?.message ?? '取得できませんでした', checkedAt: new Date().toISOString() };
  }
  feedStatus = next;
  drawFeedState();
  if (manual) {
    if (next.state === 'ok') toast(`最新取得相場を確認しました（${feed?.source ?? ''}）`);
    else if (next.state === 'none') toast('公開の買取相場データはまだありません');
    else toast(`${next.msg}（前回の価格はそのまま表示します）`, true);
  }
}

/**
 * 相場ファイル（PCで作った個人用の控え）を取り込む。中身を確かめてから、今の相場より新しいときだけ置き換える
 * （古いファイルで最新の価格を上書きしない）。所持枚数・画像・自分で記録した価格は変えない
 */
async function importPriceFile(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  let f;
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('ファイルが大きすぎます。');
    f = parseFeed(JSON.parse(await file.text()), catalog);
  } catch (err) {
    await confirmDialog({ title: '取り込めません', body: `<p class="warn">${esc(err instanceof SyntaxError ? '相場ファイルとして読み込めませんでした。' : err.message)}</p><p class="note">今の相場はそのまま残しています。</p>`, ok: '閉じる', cancel: false });
    return;
  }
  const n = Object.keys(f.cards).length;
  if (feed && f.fetchedAt < feed.fetchedAt) {
    await confirmDialog({ title: '古い相場ファイルです', body: `<p class="warn">このファイル（${esc(dt(f.fetchedAt))} 取得）は、今の相場（${esc(dt(feed.fetchedAt))} 取得）より古いため取り込みません。</p>`, ok: '閉じる', cancel: false });
    return;
  }
  const ok = await confirmDialog({
    title: '相場ファイルを取り込みますか？',
    body: `<p>取得元：<b>${esc(f.source)}</b>（買取価格）<br>取得日：${esc(dt(f.fetchedAt))}<br>価格のあるカード：<b data-test="pf-count">${n}</b> / ${catalog.series.reduce((a, s) => a + s.cards.length, 0)} 種類</p>
      <p class="note">取り込むと、今の相場データと置き換わります。所持枚数・画像・自分で記録した価格は変わりません。</p>`,
    ok: '取り込む',
  });
  if (!ok) return;
  feed = f;
  await store.saveFeed(f);
  feedStatus = { state: 'ok', msg: '', checkedAt: new Date().toISOString() };
  toast(`相場を取り込みました（${n} 種類）`);
  redrawPrices();
}

/** 日付だけ（取得元の記録日） */
const dd = (iso) => (iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '');
const dt = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const yen = (n) => `¥${fmt(n)}`;

/** 価格の変動（同じ取得元の前回価格との比較） */
function changeHtml(pi, withPct = false) {
  if (!pi) return '';
  if (pi.diff === null) return '<span class="chg none" data-chg="none">比較対象なし</span>';
  if (pi.diff === 0) return `<span class="chg flat" data-chg="flat">→ 変動なし${withPct ? '（0.0%）' : ''}</span>`;
  const up = pi.diff > 0;
  const p = withPct && pi.pctChange !== null ? `（${up ? '+' : ''}${pi.pctChange.toFixed(1)}%）` : '';
  return `<span class="chg ${up ? 'up' : 'down'}" data-chg="${up ? 'up' : 'down'}">${up ? '↑' : '↓'} ${fmt(Math.abs(pi.diff))}円${p}</span>`;
}

/** カード写真のすぐ下：買取相場（未取得なら「相場未取得」。0円は ¥0） */
function priceHtml(c) {
  const pi = priceInfo(state, feed, c.id);
  return `<div class="pr${pi ? '' : ' nop'}" data-test="price"><span class="pl">買取相場</span>
    <b class="pv">${pi ? yen(pi.p) : '相場未取得'}</b>${pi ? changeHtml(pi) : ''}</div>`;
}

/** 枚数の下：評価額（所持枚数×買取価格） */
function evalHtml(c) {
  const pi = priceInfo(state, feed, c.id);
  const n = countOf(state, c.id);
  return `<div class="ev" data-test="eval">評価額 <b>${pi ? yen(n * pi.p) : '－'}</b></div>`;
}

/** 価格が変わったとき：一覧はカードごとに書き換え（スクロール位置はそのまま）、ほかの画面は作り直す */
function redrawPrices() {
  if ($main.querySelector('#grid')) {
    for (const el of $main.querySelectorAll('.cell[data-id]')) updateCell(el.dataset.id);
    updateListHead();
  } else if ($main.querySelector('.overall')) renderHome();
  if ($viewer.open) drawViewer($viewer.dataset.id, viewerFull);
  drawFeedState();
}

/** 設定画面の相場の状態 */
function drawFeedState() {
  const $s = document.getElementById('pricestate');
  if (!$s) return;
  const btn = document.getElementById('pricefetch');
  if (btn) btn.disabled = feedStatus.state === 'loading';
  const bar = document.getElementById('pricebar');
  if (bar) bar.style.width = feedStatus.state === 'loading' ? '60%' : '100%';
  $s.innerHTML = feedStateHtml();
}

function feedStateHtml() {
  const last = feed
    ? `<span class="ok">✓ 最新取得相場：${esc(feed.source)}（買取価格）・${esc(dd(feed.fetchedAt))} の記録${feed.checkedAt ? `（${esc(dt(feed.checkedAt))} 取得）` : ''}・${fmt(Object.keys(feed.cards).length)} 種類</span>`
    : '買取相場データ：なし';
  const st = feedStatus.state === 'loading' ? '<br>最新相場を確認中…'
    : feedStatus.state === 'error' ? `<br><span class="warnline">${esc(feedStatus.msg.replace(/。$/, ''))}。${feed ? '前回取得した価格をそのまま表示しています。' : ''}</span>`
      : feedStatus.state === 'none' ? `<br>${esc(feedStatus.msg)}（${esc(dt(feedStatus.checkedAt))} 確認）` : feedStatus.checkedAt ? `<br>${esc(dt(feedStatus.checkedAt))} に確認` : '';
  return `${last}${st}`;
}

/** 保存・設定を開く前の画面（閉じたときに戻る場所とスクロール位置） */
let curHash = '#/';
let settingsReturn = null;
const isSettingsPage = (h) => h === '/settings' || /^\/history(\/|$)/.test(h);

function route() {
  const h = location.hash.replace(/^#/, '') || '/';
  const prevHash = curHash, prevY = window.scrollY;
  curHash = `#${h}`;
  if (isSettingsPage(h) && !isSettingsPage(prevHash.replace(/^#/, '') || '/')) settingsReturn = { hash: prevHash, y: prevY };
  const restoreY = !isSettingsPage(h) && isSettingsPage(prevHash.replace(/^#/, '') || '/') && settingsReturn && settingsReturn.hash === curHash ? settingsReturn.y : null;
  boxDraw = null;
  psaDraw = null;
  document.getElementById('gear')?.removeAttribute('aria-current');
  routeTo(h);
  if (restoreY !== null) { window.scrollTo(0, restoreY); requestAnimationFrame(() => window.scrollTo(0, restoreY)); }
}

// ---------- 絞り込み・並べ替えの折りたたみ（Ver.2.2.1） ----------
// 一覧の操作欄（.controls：通常カード・PSA10・BOX・図鑑・ほしいカード）を、上部に固定した1行のボタンにまとめる。
// - 初期は折りたたみ。ボタンで開閉。開いた欄はカード一覧の上に重ねて表示する（一覧の位置は動かない＝開閉でスクロール位置がずれない）
// - 開いたまま下へスクロールすると自動で閉じる（検索文字の入力中・条件の選択直後は閉じない）
// - 中身（各画面の検索・絞り込み・並べ替え）はそのまま。閉じても条件は変えず、ボタンに今の条件と件数を表示する
const FOLD_LABEL_RE = /（[^）]*）|\([^)]*\)/g;
const foldText = (s) => s.replace(FOLD_LABEL_RE, '').replace(/\s+/g, ' ').trim();
function foldSummary(ctl) {
  const parts = [];
  const seg = ctl.querySelector('.seg');
  const segOn = seg?.querySelector('button[aria-pressed="true"]');
  if (segOn && segOn !== seg.querySelector('button')) parts.push(foldText(segOn.textContent));
  for (const c of ctl.querySelectorAll('.chips button[aria-pressed="true"]')) parts.push(foldText(c.textContent));
  for (const s of ctl.querySelectorAll('select')) if (s.selectedIndex > 0) parts.push(foldText(s.options[s.selectedIndex].textContent));
  for (const i of ctl.querySelectorAll('input[type=search]')) if (i.value.trim()) parts.push(`「${i.value.trim()}」`);
  const info = ctl.nextElementSibling?.classList.contains('resultinfo') ? ctl.nextElementSibling.textContent : '';
  const n = info.match(/([\d,]+)\s*(種類|商品|件|枚)/);
  return { cond: parts.length ? parts.join('・') : '条件なし', count: n ? `${n[1]} ${n[2]}` : '' };
}
function foldControls(ctl) {
  if (ctl.querySelector(':scope > .cbar')) return;
  const panel = document.createElement('div');
  panel.className = 'cpanel';
  panel.id = `cpanel-${Math.random().toString(36).slice(2, 8)}`;
  while (ctl.firstChild) panel.appendChild(ctl.firstChild);
  const bar = document.createElement('button');
  bar.type = 'button';
  bar.className = 'cbar';
  bar.dataset.test = 'cbar';
  bar.setAttribute('aria-controls', panel.id);
  bar.innerHTML = '<span class="ctog">絞り込み・並べ替え<span class="chev" aria-hidden="true"></span></span><span class="csum" data-test="csum"></span><span class="ccount" data-test="ccount"></span>';
  ctl.append(bar, panel);
  ctl.classList.add('fold', 'folded');
  bar.setAttribute('aria-expanded', 'false');
  const upd = () => {
    const { cond, count } = foldSummary(ctl);
    bar.querySelector('.csum').textContent = cond;
    bar.querySelector('.ccount').textContent = count;
  };
  bar.addEventListener('click', () => setFold(ctl, !ctl.classList.contains('folded')));
  const touch = () => { foldState.lastUse = Date.now(); queueMicrotask(upd); };
  for (const ev of ['input', 'change', 'click', 'focusin', 'pointerdown']) panel.addEventListener(ev, touch);
  panel.addEventListener('focusout', () => setTimeout(() => { foldState.openY = window.scrollY; }, 400)); // キーボードを閉じたときの画面の戻りで閉じないように
  const info = ctl.nextElementSibling;
  if (info?.classList.contains('resultinfo')) new MutationObserver(upd).observe(info, { childList: true, characterData: true, subtree: true });
  upd();
}
const foldState = { openY: 0, lastUse: 0 };
function setFold(ctl, folded) {
  ctl.classList.toggle('folded', folded);
  ctl.querySelector(':scope > .cbar')?.setAttribute('aria-expanded', String(!folded));
  if (!folded) { foldState.openY = window.scrollY; foldState.lastUse = Date.now(); }
  else if (ctl.contains(document.activeElement) && document.activeElement !== ctl.querySelector(':scope > .cbar')) document.activeElement.blur();
}
// 上部に固定する位置＝ヘッダーの実際の高さ（ヘッダーは中身で 52px より高くなるため）
{ const tb = document.getElementById('topbar'); if (tb && window.ResizeObserver) new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${tb.offsetHeight}px`)).observe(tb); }
// 画面を描き直すたびに（$main の中身が変わったら）操作欄を折りたたみ式にする
new MutationObserver(() => { for (const c of $main.querySelectorAll('.controls:not(.fold)')) foldControls(c); }).observe($main, { childList: true });
window.addEventListener('scroll', () => {
  const ctl = $main.querySelector('.controls.fold:not(.folded)');
  if (!ctl) return;
  const y = window.scrollY;
  if (y < foldState.openY) { foldState.openY = y; return; } // 上へ戻った分は基準を上げる
  const a = document.activeElement;
  const typing = ctl.contains(a) && a.matches('input[type=search], input[type=text]');
  if (typing || Date.now() - foldState.lastUse < 800) return;
  if (y - foldState.openY > 40) setFold(ctl, true);
}, { passive: true });

function routeTo(h) {
  // #/s/シリーズコード（all＝全シリーズ）。?r=レアリティ で、そのレアリティに絞り込んで開く
  const m = h.match(/^\/s\/([^/?]+)(?:\?r=([^&]*))?$/);
  if ($viewer.open) $viewer.close();
  // ほしいカード一覧から離れるときは、スクロール位置を控える（戻ったときに同じ位置から）
  if (wantsDraw || $main.querySelector('[data-test=wempty]')) wantsScrollY = window.scrollY;
  wantsDraw = null;
  wantsDirty = false;
  $back.setAttribute('href', '#/');
  document.querySelectorAll('.tabbar a').forEach((a) => a.removeAttribute('aria-current'));
  const hm = h.match(/^\/history(?:\/([\w-]+))?$/);
  const bm = h.match(/^\/boxes(?:\/history(?:\/([\w-]+))?)?$/);
  const zm = h.match(/^\/zukan(?:\/([^/?]+))?$/);
  const pm = h.match(/^\/psa10(?:\/history(?:\/([\w-]+))?)?$/);
  const code = m ? decodeURIComponent(m[1]) : null;
  if (m && (code === ALL || catalog.series.some((s) => s.code === code))) {
    if (m[2] !== undefined) filters[code] = { own: 'all', rarity: decodeURIComponent(m[2]), q: '', sort: filters[code]?.sort ?? 'number' };
    renderList(code);
    document.querySelector('.tabbar a[data-tab="home"]').setAttribute('aria-current', 'page');
  } else if (zm) {
    const zc = zm[1] ? decodeURIComponent(zm[1]) : null;
    if (zc && fullCatalog.series.some((s) => s.code === zc)) renderZukanList(zc); else renderZukanHome();
    document.querySelector('.tabbar a[data-tab="zukan"]').setAttribute('aria-current', 'page');
  } else if (h === '/wants') {
    renderWants();
    requestAnimationFrame(() => window.scrollTo(0, wantsScrollY));
    document.querySelector(`.tabbar a[data-tab="${wantsFrom === 'zukan' ? 'zukan' : 'home'}"]`).setAttribute('aria-current', 'page');
  } else if (bm) {
    if (h === '/boxes') renderBoxes(); else if (bm[1]) renderBoxHistoryDetail(bm[1]); else renderBoxHistory();
    document.querySelector('.tabbar a[data-tab="boxes"]').setAttribute('aria-current', 'page');
  } else if (pm) {
    if (h === '/psa10') renderPsa(); else if (pm[1]) renderPsaHistoryDetail(pm[1]); else renderPsaHistory();
    document.querySelector('.tabbar a[data-tab="psa10"]').setAttribute('aria-current', 'page');
  } else if (h === '/session') {
    renderSessionPage();
    document.querySelector('.tabbar a[data-tab="home"]').setAttribute('aria-current', 'page');
  } else if (hm) {
    if (hm[1]) renderHistoryDetail(hm[1]); else renderHistory();
    document.getElementById('gear')?.setAttribute('aria-current', 'page');
  } else if (h === '/settings') {
    renderSettings();
    document.getElementById('gear')?.setAttribute('aria-current', 'page');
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
          <ol class="steps"><li>「保存・設定」→「画像をまとめて取り込む」で画像パックを選ぶと、Safariでは<b>ホーム画面のアイコンだけ</b>を設定します（すぐに終わります）。</li>
          <li>共有ボタン →「ホーム画面に追加」。</li><li>ホーム画面のアプリを開き、<b>アプリの中で</b>もう一度「画像をまとめて取り込む」を選びます（画像はここで1回だけ取り込みます）。</li></ol>
          <p class="note">Safariとホーム画面のアプリは保存場所が別のため、画像と所持チェックはアプリの中で使ってください。</p>
          <div class="btns"><a class="btn primary" href="#/settings">保存・設定へ</a></div></section>`
      : `<section class="panel guide" data-test="guide-import"><h2>カード画像を表示するには</h2>
          <p>「保存・設定」→<b>「画像をまとめて取り込む」</b>で「ポケモンカード画像集.pccpack」を選ぶと、カード画像・パック写真・ホーム画面のアイコンをまとめて取り込みます（1回だけ）。</p>
          ${t.owned === 0 && isIOS() ? '<p class="note">Safariで付けた所持チェックは、Safariで保存したバックアップを「バックアップから復元」で読み込むと移せます。</p>' : ''}
          <div class="btns"><a class="btn primary" href="#/settings">保存・設定へ</a></div></section>`;
  }
  $main.innerHTML = `${guide}
    <div id="sbarwrap">${sessionBarHtml(allCards(catalog), ALL)}</div>
    ${wantEntryHtml('home')}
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
    ${assetHtml()}
    ${totalAssetsHtml()}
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
            <div class="note sub">${valueLineHtml(valueStats(state, feed, s.cards), 'sval')}</div>
            ${seriesWantHtml(s)}
            ${seriesSessionHtml(s)}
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
    <p class="note histlink"><a href="#/history" data-test="histlink">カード登録履歴 ›</a></p>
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
      ${valueLineHtml(valueStats(state, feed, s.cards.filter((c) => c.rarity === r.rarity)), 'rval')}
    </a>`).join('')}</div>`;
}

/** シリーズ・レアリティの参考資産額の1行（価格未取得の所持カードがあれば、取得済み価格だけの評価と明示） */
function valueLineHtml(v, cls) {
  return `<span class="${cls}" data-test="value">参考資産額 <b data-k="value">${v.ownedPriced ? yen(v.total) : '－'}</b>${v.partial ? `<small data-k="partial">（取得済み価格のみ・未取得 ${v.unpricedTypes} 種類）</small>` : ''}</span>`;
}

/** ホーム：コレクションの参考資産額（買取価格ベース） */
function assetHtml() {
  const v = valueStats(state, feed, allCards(catalog));
  const own = Object.values(state.prices ?? {}).reduce((n, l) => n + l.length, 0);
  const off = !navigator.onLine;
  const src = feed ? `最新取得相場：${esc(feed.source)}・${esc(dd(feed.fetchedAt))} の記録${feed.checkedAt ? `（${esc(dt(feed.checkedAt))} 取得）` : ''}。毎日自動更新（リアルタイム価格ではありません）。` : (imageMode === 'import' && !hasPriceKey ? '<b data-test="asset-setup">初回設定：</b>「保存・設定」で自動更新の合言葉を入力すると、毎日の買取相場が自動で反映されます。' : '買取相場データはまだありません。');
  return `<section class="panel asset" data-test="asset" aria-label="コレクションの参考資産額">
    <h2>コレクションの参考資産額（買取価格）</h2>
    <div class="abig" data-test="asset-total">${v.ownedPriced ? yen(v.total) : '－'}</div>
    ${v.partial ? `<p class="partial" data-test="asset-partial">取得済み価格に基づく参考評価額です（価格未取得の所持カード ${v.unpricedTypes} 種類・${v.unpricedCopies} 枚は含みません）</p>` : ''}
    <div class="astats">
      <div><span>コレクション用評価額<small>（各カード1枚分）</small></span><b data-test="asset-collection">${v.ownedPriced ? yen(v.collection) : '－'}</b></div>
      <div><span>重複カードの参考買取総額</span><b data-test="asset-dupes">${v.ownedPriced ? yen(v.dupes) : '－'}</b></div>
      <div><span>価格取得率</span><b data-test="asset-coverage">${pct(v.coverage)}%<small>（${v.priced} / ${v.cards} 種類）</small></b></div>
      <div><span>価格未取得の所持カード</span><b data-test="asset-unpriced">${v.unpricedTypes} 種類・${v.unpricedCopies} 枚</b></div>
    </div>
    <p class="note">${off ? '<b data-test="asset-offline">オフライン：</b>' : ''}${src}${own ? `自分で記録した買取価格 ${own} 件を含みます。` : 'カードの拡大画面で、お店で確認した買取価格を記録できます。'}</p>
  </section>`;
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
  if (['SAR', 'MA', 'UR', 'MUR', 'FUR', 'RGB'].includes(r)) return 'sar';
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
  if (img.dataset.pfallback === '1') {
    const id = img.closest('[data-pid]')?.dataset.pid ?? $viewer.dataset.id;
    const c = id && psaCatalog?.byId.get(id);
    if (c) img.outerHTML = psaFaceHtml(c, !!img.closest('.vimgwrap'));
    return;
  }
  if (img.dataset.bfallback === '1') { img.outerHTML = '<span class="bnoimg"><b>画像未取得</b></span>'; return; }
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

// ---------- ほしいカード（Ver.1.9.2） ----------

/** Lucide の Star アイコン（ISC ライセンス）。on＝塗りつぶし */
const STAR_PATH = 'M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z';
const starSvg = (on, size = 20) => `<svg class="star" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${on ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;

/** カード画像の右上の星（所持枚数に関係なく、すべてのカード） */
function wstarHtml(c, inList = true) {
  const on = isWanted(state, c.id);
  return `<button type="button" class="wstar${on ? ' on' : ''}"${inList ? ' data-act="want"' : ''} data-want="${esc(c.id)}" aria-pressed="${on}" aria-label="${esc(`${numLabel(c)} ${c.name}`)} を${on ? 'ほしいカードから外す' : 'ほしいカードに登録'}">${starSvg(on)}</button>`;
}

/** 星を付ける・外す（一覧・図鑑・拡大画面・ほしいカード一覧で共通）。登録した時点で保存する */
function toggleWant(id) {
  const on = !isWanted(state, id);
  try {
    state = setWant(state, id, on);
  } catch (err) {
    toast(err.message, true);
    return;
  }
  persist();
  updateCell(id);
  updateZcell(id);
  updateListHead();
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  wantsChanged();
  toast(on ? 'ほしいカードに登録しました' : 'ほしいカードから外しました');
}

/** ほしいカードの数が変わったとき：ほしいカード一覧（拡大画面を開いている間は、閉じたときに）と、件数の表示を更新 */
let wantsDraw = null;
let wantsDirty = false;
function wantsChanged() {
  if (wantsDraw) { if ($viewer.open) wantsDirty = true; else wantsDraw(); }
  const n = wantCards(state, fullCatalog).length;
  $main.querySelectorAll('[data-test=wantcount]').forEach((el) => { el.textContent = fmt(n); });
  const wf = $main.querySelector('#wantf');
  if (wf && listSeries) wf.innerHTML = wantLabel(listSeries.cards);
  const zf = $main.querySelector('#zwantf');
  if (zf) zf.innerHTML = wantLabel(fullCatalog.series.find((x) => x.code === zf.dataset.code)?.cards ?? []);
}
const wantLabel = (cards) => { const n = cards.filter((c) => isWanted(state, c.id)).length; return `${starSvg(true, 14)} ほしい${n ? `（${n}）` : ''}`; };

/** ホーム（コレクション・図鑑）の「ほしいカード一覧」の入口 */
function wantEntryHtml(from) {
  const n = wantCards(state, fullCatalog).length;
  return `<a class="wentry" href="#/wants" data-from="${from}" data-test="wantentry">
    <span class="wicon">${starSvg(true, 26)}</span>
    <span class="wtext"><b>ほしいカード一覧</b><small>全シリーズ <b data-test="wantcount">${fmt(n)}</b> 種類</small></span>
    <span class="chev" aria-hidden="true">›</span></a>`;
}

function cellHtml(c) {
  const n = countOf(state, c.id);
  const label = `${numLabel(c)} ${c.name}（${c.rarity}）`;
  return `<div class="cell${n ? ' owned' : ''}${n > 1 ? ' dupe' : ''}${isWanted(state, c.id) ? ' want' : ''}${c.official === false ? ' unofficial' : ''}" data-id="${esc(c.id)}">
    <button type="button" class="zoom" data-act="zoom" aria-label="${esc(label)} を拡大表示">
      <div class="img">${c.image ? imgHtml(c) : faceHtml(c)}</div>
    </button>
    <span class="wslot">${wstarHtml(c)}</span>
    ${priceHtml(c)}
    <div class="meta"><span>${listSeries?.code === ALL ? `${esc(c.series)} ` : ''}${esc(numLabel(c))}</span><span class="rar">${esc(c.rarity)}</span></div>
    <div class="cname" title="${esc(c.name)}">${esc(c.name)}</div>
    ${qtyHtml(c)}
    ${deltaHtml(c)}
    ${evalHtml(c)}
  </div>`;
}

/** 今回の増減（変えていないカードは何も表示しない）：増えたら緑の「今回 ＋2枚」、減ったら赤の「今回 －1枚」 */
function deltaHtml(c) {
  const d = sessionDelta(state, c.id);
  return `<div class="sdelta${d > 0 ? ' plus' : d < 0 ? ' minus' : ''}" data-test="sdelta">${d ? `今回 ${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}枚` : ''}</div>`;
}

/** 枚数を変えたカードだけを書き換える（一覧を作り直さないので、スクロール位置はそのまま） */
function updateCell(id) {
  const el = $main.querySelector(`.cell[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  const n = countOf(state, id);
  el.classList.toggle('owned', n > 0);
  el.classList.toggle('dupe', n > 1);
  el.classList.toggle('want', isWanted(state, id));
  const c = catalog.byId.get(id);
  el.querySelector('.wslot').innerHTML = wstarHtml(c);
  el.querySelector('.qty').outerHTML = qtyHtml(c);
  el.querySelector('.sdelta').outerHTML = deltaHtml(c);
  el.querySelector('.pr').outerHTML = priceHtml(c);
  el.querySelector('.ev').outerHTML = evalHtml(c);
}

function listHeadHtml(st) {
  return `<span class="count"><span data-test="owned">${st.owned}</span> / ${st.total}<span class="r" data-test="rate">${pct(st.rate)}%</span></span>
      <div class="bar" role="progressbar" aria-label="達成率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${st.rate}"><span style="width:${st.rate}%"></span></div>
      <span class="lsub">未所持 <b data-test="missing">${st.missing}</b>・計 <b data-test="copies">${fmt(st.copies)}</b> 枚・重複 <b data-test="dupes">${fmt(st.dupes)}</b> 枚</span>
      <span class="lsub">${valueLineHtml(valueStats(state, feed, listSeries.cards), 'lval')}</span>`;
}

function updateListHead() {
  const sb = $main.querySelector('#sbarwrap');
  if (sb) sb.innerHTML = sessionBarHtml(listSeries ? listSeries.cards : allCards(catalog), listSeries ? listSeries.code : ALL);
  const head = $main.querySelector('.listhead');
  if (!head || !listSeries) return;
  const af = $main.querySelector('#addedf');
  if (af) af.textContent = addedLabel(listSeries.cards);
  head.innerHTML = listHeadHtml(seriesStats(state, listSeries));
  const rt = $main.querySelector('.rlist');
  if (rt) rt.outerHTML = rarityTableHtml(listSeries.code);
}

/** 表示中のカード一覧（シリーズ または 全シリーズ） */
let listSeries = null;
let listDraw = null;

// ---------- 今回の登録（Ver.1.8.3） ----------

const addedLabel = (cards) => { const n = sessionStats(state, cards).addedTypes; return `今回追加${n ? `（${n}）` : ''}`; };
const dtShort = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const dtFull = (iso) => new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** 今回の登録状況（コンパクトな1枠）。今回変えたカードがなければ表示しない */
function sessionBarHtml(cards, scope) {
  const st = sessionStats(state, cards);
  if (!st.changedTypes) return '';
  const copies = statsOf(state, cards).copies;
  return `<section class="sbar" data-test="sbar" aria-label="今回の登録状況">
    <div class="sbt">今回の登録${scope === ALL ? '' : `（${esc(scope)}）`}<small>${esc(dtShort(st.startedAt))} から</small></div>
    <div class="sbn"><button type="button" class="sblink" data-sb="added" data-test="sb-types">追加 <b data-k="types">${fmt(st.addedTypes)}</b> 種類</button>
      <span class="plus">＋<b data-k="added">${fmt(st.added)}</b> 枚</span>${st.removed ? `<span class="minus">減少 <b data-k="removed">${fmt(st.removed)}</b> 枚</span>` : ''}
      <span>総所持 <b data-k="copies">${fmt(copies)}</b> 枚</span></div>
    <div class="sbbtns"><button type="button" class="btn" data-sb="added">今回追加を見る</button><button type="button" class="btn" data-sb="end" data-test="sb-end">今回の登録を終了する</button></div>
  </section>`;
}

/** ホーム・図鑑のシリーズ別：ほしいカードの種類数（星のあるシリーズだけ） */
function seriesWantHtml(s) {
  const n = wantStats(state, null, s.cards).types;
  return n ? `<div class="note sub swant" data-test="series-want">${starSvg(true, 13)} ほしい <b>${n}</b> 種類</div>` : '';
}

/** ホームのシリーズ別：今回の追加（変えたシリーズだけ） */
function seriesSessionHtml(s) {
  const st = sessionStats(state, s.cards);
  if (!st.changedTypes) return '';
  const parts = [st.added ? `<span class="plus">＋${fmt(st.added)}枚（${fmt(st.addedTypes)}種類）</span>` : '', st.removed ? `<span class="minus">－${fmt(st.removed)}枚</span>` : ''].filter(Boolean);
  return `<div class="note sub sdl" data-test="series-session">今回 ${parts.join(' ')}</div>`;
}

// 今回の登録状況の操作（ホーム・一覧で共通）
$main.addEventListener('click', (e) => {
  const b = e.target.closest('[data-sb]');
  if (!b) return;
  e.preventDefault();
  if (b.dataset.sb === 'end') { endFlow(); return; }
  // 今回追加を見る：一覧ではその場で絞り込み、ホームでは全シリーズの「今回の登録」画面
  if (listSeries && listDraw && $main.querySelector('#addedf')) {
    const f = filters[listSeries.code];
    f.added = true;
    $main.querySelector('#addedf').setAttribute('aria-pressed', 'true');
    listDraw();
    $main.querySelector('#grid')?.scrollIntoView({ block: 'start' });
  } else location.hash = '#/session';
});

/** 今回の登録を終了する：内容を確認してから履歴に保存し、今回の増減の表示だけを消す（所持枚数は変えない） */
async function endFlow() {
  const st = sessionStats(state);
  const items = sessionItems(state, catalog);
  const bySeries = catalog.series.map((s) => [s, sessionStats(state, s.cards)]).filter(([, x]) => x.changedTypes);
  const ok = await confirmDialog({
    title: '今回の登録を終了しますか？',
    body: items.length
      ? `<p data-test="end-sum">追加 <b>${fmt(st.addedTypes)}</b> 種類・<b class="plus">＋${fmt(st.added)}</b> 枚${st.removed ? `・減少 <b class="minus">${fmt(st.removed)}</b> 枚` : ''}</p>
        <ul class="endlist">${bySeries.map(([s, x]) => `<li>${esc(s.code)} ${esc(s.name)}：追加 ${x.addedTypes} 種類・＋${x.added} 枚${x.removed ? `・減少 ${x.removed} 枚` : ''}</li>`).join('')}</ul>
        <p class="note">この内容を「カード登録履歴」に保存し、今回の増減の表示を消します。所持枚数は変わりません。次に枚数を変えると、新しい登録が始まります。</p>`
      : '<p>今回の登録で変わったカードはありません（増やして元に戻した場合など）。履歴は作らずに終了します。</p>',
    ok: '終了する',
  });
  if (!ok) return;
  const r = endSession(state, catalog);
  state = r.state;
  await persist();
  toast(r.entry ? '今回の登録を終了し、履歴に保存しました' : '今回の登録を終了しました（変更がないため履歴は作成していません）');
  route();
}

/** 今回の登録（全シリーズ）：変えたカードの一覧 */
function renderSessionPage() {
  $title.textContent = '今回の登録';
  $back.classList.remove('hidden');
  const items = sessionItems(state, catalog);
  const st = sessionStats(state);
  $main.innerHTML = items.length
    ? `<div id="sbarwrap">${sessionBarHtml(allCards(catalog), ALL)}</div>${itemsBySeriesHtml(items, true)}`
    : '<section class="panel"><p>今回の登録で変えたカードはまだありません。カード一覧の＋で枚数を増やすと、ここに表示されます。</p><p class="note"><a href="#/history">カード登録履歴 ›</a></p></section>';
  void st;
}

/** 変えたカードの一覧（シリーズごと）。live＝今回の登録（シリーズの一覧へのリンクつき） */
function itemsBySeriesHtml(items, live = false) {
  const groups = new Map();
  for (const x of items) (groups.get(x.series) ?? groups.set(x.series, []).get(x.series)).push(x);
  return [...groups].map(([code, list]) => {
    const se = catalog.series.find((s) => s.code === code);
    const add = list.filter((x) => x.diff > 0);
    return `<section class="panel hgroup" data-series="${esc(code)}">
      <h2>${esc(code)} ${esc(se?.name ?? '')}<small>追加 ${add.length} 種類・＋${add.reduce((n, x) => n + x.diff, 0)} 枚${list.some((x) => x.diff < 0) ? `・減少 ${list.reduce((n, x) => n + Math.max(0, -x.diff), 0)} 枚` : ''}</small></h2>
      <table class="htable"><thead><tr><th>番号</th><th>カード名</th><th>前</th><th>後</th><th>増減</th></tr></thead><tbody>
      ${list.map((x) => `<tr data-id="${esc(x.id)}"><td>${esc(x.number)}</td><td>${esc(x.name || x.id)}</td><td>${x.before}</td><td>${x.after}</td><td class="${x.diff > 0 ? 'plus' : 'minus'}">${x.diff > 0 ? '＋' : '－'}${Math.abs(x.diff)}</td></tr>`).join('')}
      </tbody></table>
      ${live && se ? `<p class="note"><a href="#/s/${encodeURIComponent(code)}" data-added="${esc(code)}">${esc(code)} の一覧で「今回追加」を見る ›</a></p>` : ''}
    </section>`;
  }).join('');
}
// 「○○の一覧で今回追加を見る」：絞り込みを付けて開く
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-added]');
  if (!a) return;
  const code = a.dataset.added;
  filters[code] = { ...(filters[code] ?? { own: 'all', rarity: '', q: '', sort: 'number' }), added: true };
});

let historySeriesFilter = '';
/** カード登録履歴（閲覧だけ。所持枚数は変えない） */
function renderHistory() {
  $title.textContent = 'カード登録履歴';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/settings');
  const hist = state.history ?? [];
  const sf = historySeriesFilter;
  const rows = hist.map((h) => ({ h, ser: historySeries(h) })).filter(({ ser }) => !sf || ser.some((x) => x.series === sf));
  $main.innerHTML = `<section class="panel">
      <p class="note">「今回の登録を終了する」で保存した登録の記録です（新しい順）。タップすると、どのカードを何枚変えたかを確認できます。ここでは所持枚数は変わりません。</p>
      <label class="fld">シリーズ<select id="hseries"><option value="">全シリーズ</option>${catalog.series.map((s) => `<option value="${esc(s.code)}"${sf === s.code ? ' selected' : ''}>${esc(s.code)} ${esc(s.name)}</option>`).join('')}</select></label>
    </section>
    ${rows.length ? `<div class="hlist" data-test="hlist">${rows.map(({ h, ser }) => {
      const sx = sf ? ser.filter((x) => x.series === sf) : ser;
      const t = sx.reduce((a, x) => ({ addedTypes: a.addedTypes + x.addedTypes, added: a.added + x.added, removed: a.removed + x.removed }), { addedTypes: 0, added: 0, removed: 0 });
      return `<a class="hitem" href="#/history/${esc(h.id)}" data-test="hitem">
        <div class="hdate">${esc(dtFull(h.startedAt))} 〜 ${esc(dtShort(h.endedAt))}</div>
        <div class="hsum">追加 <b>${t.addedTypes}</b> 種類・<span class="plus">＋${t.added} 枚</span>${t.removed ? ` <span class="minus">減少 ${t.removed} 枚</span>` : ''}</div>
        <div class="hser">${sx.map((x) => `${esc(x.series)} ＋${x.added}${x.removed ? `／－${x.removed}` : ''}`).join('・')}</div>
      </a>`;
    }).join('')}</div>` : `<section class="panel"><p data-test="hempty">${hist.length ? 'このシリーズの登録履歴はありません。' : 'まだ登録履歴はありません。カードの枚数を変えたあと「今回の登録を終了する」を押すと、ここに記録されます。'}</p></section>`}`;
  $main.querySelector('#hseries').addEventListener('change', (e) => { historySeriesFilter = e.target.value; renderHistory(); });
}

function renderHistoryDetail(id) {
  const h = (state.history ?? []).find((x) => x.id === id);
  $title.textContent = '登録の内容';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/history');
  if (!h) { $main.innerHTML = '<section class="panel"><p>この登録履歴は見つかりません。</p><p><a href="#/history">カード登録履歴へ ›</a></p></section>'; return; }
  $main.innerHTML = `<section class="panel" data-test="hdetail">
      <dl class="hmeta"><dt>開始</dt><dd>${esc(dtFull(h.startedAt))}</dd><dt>終了</dt><dd>${esc(dtFull(h.endedAt))}</dd>
      <dt>追加</dt><dd><b>${h.addedTypes}</b> 種類・<span class="plus">＋${h.added} 枚</span></dd>${h.removed ? `<dt>減少</dt><dd class="minus">${h.removed} 枚</dd>` : ''}</dl>
    </section>${itemsBySeriesHtml(h.items)}`;
}

function renderList(code) {
  const series = scopeSeries(code);
  listSeries = series;
  const f = (filters[code] ??= { own: 'all', rarity: '', q: '' });
  f.sort ??= 'number';
  $title.textContent = code === ALL ? '全シリーズのカード' : `${series.name}（${series.code}）`;
  $back.classList.remove('hidden');
  const rarities = raritiesOf(series.cards, catalog.rarityOrder ?? []);
  if (f.rarity && !rarities.includes(f.rarity)) f.rarity = '';
  $main.innerHTML = `
    <div class="listhead">${listHeadHtml(seriesStats(state, series))}</div>
    <div id="sbarwrap">${sessionBarHtml(series.cards, code)}</div>
    <details class="rdetails"><summary>レアリティ別の集計</summary>${rarityTableHtml(code)}</details>
    <div class="controls">
      <div class="seg" role="group" aria-label="表示するカード">
        <button type="button" data-own="all" aria-pressed="${f.own === 'all'}">すべて</button>
        <button type="button" data-own="owned" aria-pressed="${f.own === 'owned'}">所持済み</button>
        <button type="button" data-own="missing" aria-pressed="${f.own === 'missing'}">未所持</button>
        <button type="button" data-own="dupes" aria-pressed="${f.own === 'dupes'}">重複あり</button>
      </div>
      <div class="chips"><button type="button" id="addedf" class="chip" aria-pressed="${!!f.added}">${addedLabel(series.cards)}</button><button type="button" id="wantf" class="chip wchip" aria-pressed="${!!f.want}" data-test="wantf">${wantLabel(series.cards)}</button></div>
      <div class="row2">
        <select id="rarity" aria-label="レアリティで絞り込み">
          <option value="">全レアリティ</option>
          ${rarities.map((r) => `<option value="${esc(r)}"${f.rarity === r ? ' selected' : ''}>${esc(rarityLabel(r))}（${series.cards.filter((c) => c.rarity === r).length}）</option>`).join('')}
        </select>
        <select id="sort" aria-label="並べ替え">
          <option value="number"${f.sort === 'number' ? ' selected' : ''}>カード番号順</option>
          <option value="high"${f.sort === 'high' ? ' selected' : ''}>買取価格が高い順</option>
          <option value="low"${f.sort === 'low' ? ' selected' : ''}>買取価格が安い順</option>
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
    const list = sortCards(filterCards(series.cards, state, f), state, feed, f.sort);
    viewerList = list.map((c) => c.id);
    $info.textContent = `${list.length} 種類を表示中（全 ${series.cards.length} 種類）`;
    $grid.innerHTML = list.length ? list.map(cellHtml).join('') : '<p class="empty">該当するカードはありません</p>';
  };
  draw();
  listDraw = draw;
  $main.querySelector('#addedf').addEventListener('click', (e) => {
    f.added = !f.added;
    e.currentTarget.setAttribute('aria-pressed', String(f.added));
    draw();
  });
  $main.querySelector('#wantf').addEventListener('click', (e) => {
    f.want = !f.want;
    e.currentTarget.setAttribute('aria-pressed', String(f.want));
    draw();
  });

  $main.querySelectorAll('.controls .seg button').forEach((b) => b.addEventListener('click', () => {
    f.own = b.dataset.own;
    $main.querySelectorAll('.controls .seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  $main.querySelector('#rarity').addEventListener('change', (e) => { f.rarity = e.target.value; draw(); });
  $main.querySelector('#q').addEventListener('input', (e) => { f.q = e.target.value; draw(); });
  $main.querySelector('#sort').addEventListener('change', (e) => { f.sort = e.target.value; draw(); });

  $grid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('.cell').dataset.id;
    // 枚数を変えたカードが絞り込みの条件から外れても、誤操作に気づけるようその場に残す（一覧は作り直さない）
    if (btn.dataset.act === 'zoom') openViewer(id);
    else if (btn.dataset.act === 'want') toggleWant(id); // 星：拡大画面は開かない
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
    // 今回の登録の増減も同時に記録（ほしいカードの星は所持枚数では変えない＝Ver.1.9.3）
    state = applyCounts(state, setCount(state, id, n));
  } catch (err) {
    toast(err.message, true); // 不正な値は保存しない
    return;
  }
  updateCell(id);
  updateListHead();
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  wantsChanged();
  persist();
}

/** 枚数を数字で入力する画面。0〜9999 の整数だけ受け付ける（決定するまで保存データは変えない） */
function countDialog(c, opt = null) {
  const unit = opt?.unit ?? '枚';
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<form method="dialog" class="dlg" novalidate><h2>${unit === '箱' ? '所持箱数を入力' : '所持枚数を入力'}</h2>
      <p class="note">${opt ? esc(c.name) : `${esc(numLabel(c))} ${esc(c.name)}（${esc(c.rarity)}）`}</p>
      <label class="countin"><input type="text" id="countinput" inputmode="numeric" pattern="[0-9]*" autocomplete="off" maxlength="5" value="${opt ? opt.current : countOf(state, c.id)}" aria-label="${unit === '箱' ? '所持箱数' : '所持枚数'}"> ${unit}</label>
      <p class="warn hidden" id="counterr" role="alert"></p>
      <p class="note">0〜${MAX_COUNT} の整数（0${unit}で未所持）</p>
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

// 閉じたあとは開く前の一覧のスクロール位置に戻す（iPhone でダイアログの開閉時に位置がずれることがあるため）
let viewerScrollY = null;
/** 'collection'＝コレクション（枚数・相場あり）／'zukan'＝図鑑（鑑賞だけ）／'wants'＝ほしいカード一覧（コレクションのカードは枚数・相場あり、図鑑だけのカードは鑑賞） */
let viewerMode = 'collection';
function openViewer(id, mode = 'collection') {
  viewerMode = mode;
  viewerIndex = viewerList.indexOf(id);
  drawViewer(id);
  if (!$viewer.open) {
    viewerScrollY = window.scrollY;
    $viewer.showModal();
    $viewer.scrollTop = 0;
  }
}
$viewer.addEventListener('close', () => {
  // ほしいカード一覧：拡大画面で星を外した・入手したカードは、閉じたときに一覧から外す
  if (wantsDirty && wantsDraw) { wantsDirty = false; wantsDraw(); }
  if (viewerScrollY === null) return;
  const y = viewerScrollY;
  viewerScrollY = null;
  if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
  requestAnimationFrame(() => { if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y); });
});

/** 拡大画面：ほしいカードの切り替え（所持枚数に関係なく表示） */
function vwantHtml(c) {
  const on = isWanted(state, c.id);
  return `<button type="button" class="btn vwant${on ? ' on' : ''}" data-v="want" aria-pressed="${on}" data-test="vwant">${starSvg(on)}<span>${on ? 'ほしいカードに登録済み' : 'ほしいカードに登録'}</span></button>`;
}

/** 拡大画面：今回の増減（登録前 → 今回 → 現在）。変えていないカードは表示しない */
function vsessionHtml(c) {
  const d = sessionDelta(state, c.id);
  if (!d) return '';
  const now = countOf(state, c.id);
  return `<div class="vsession" data-test="vsession"><span>登録前 <b>${fmt(now - d)}</b>枚</span><span class="${d > 0 ? 'plus' : 'minus'}">今回 <b>${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}</b>枚</span><span>現在 <b>${fmt(now)}</b>枚</span></div>`;
}

// 拡大画面のスワイプ（Ver.1.8.3：下スワイプで閉じる／Ver.1.9.0：左右スワイプで前後のカード）
// - カード画像（またはその上の余白）から始めた操作だけ。ボタン・枚数・価格推移グラフなどから始めた操作は対象外
// - 最初に大きく動いた向きで決める（横＝前後のカード、下＝閉じる）。途中で向きは変えない＝左右と下が干渉しない
// - 下スワイプは画面がいちばん上までスクロールされているときだけ（途中なら通常のスクロール）
// - 一定の距離か速さを超えたら実行し、短いときは元の位置に戻す
const swipe = { st: null, busy: false }; // busy：カードを切り替えるアニメーションの途中（次のスワイプは受け付けない）
function vbodyEl() { return $viewer.querySelector('.vbody'); }
/** 前後のカードへ（検索・絞り込みの表示対象の中で） */
function viewerGo(step) {
  const i = viewerIndex + step;
  if (i < 0 || i >= viewerList.length) return false;
  viewerIndex = i;
  drawViewer(viewerList[i]);
  $viewer.scrollTop = 0;
  return true;
}
$viewer.addEventListener('touchstart', (e) => {
  swipe.st = null;
  if (e.touches.length !== 1 || swipe.busy) return;
  const t = e.touches[0];
  const wb = $viewer.querySelector('.vimgwrap')?.getBoundingClientRect().bottom ?? 0;
  if (t.clientY > wb || e.target.closest('button, a, input, select, .qty, .vprice, .chart')) return;
  const now = performance.now();
  swipe.st = { x: t.clientX, y: t.clientY, dx: 0, dy: 0, mode: null, scrolled: $viewer.scrollTop > 2, lastX: t.clientX, lastY: t.clientY, lastT: now, v: 0 };
}, { passive: true });
$viewer.addEventListener('touchmove', (e) => {
  const sw = swipe.st;
  if (!sw) return;
  const t = e.touches[0];
  const dx = t.clientX - sw.x, dy = t.clientY - sw.y;
  if (!sw.mode) {
    if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
    if (Math.abs(dx) > Math.abs(dy)) sw.mode = viewerList.length > 1 ? 'h' : null;
    else if (dy > 0 && !sw.scrolled && $viewer.scrollTop <= 2) sw.mode = 'v';
    if (!sw.mode) { swipe.st = null; return; }
    $viewer.classList.add('dragging');
  }
  e.preventDefault(); // スワイプ中は画面のスクロール（iPhone の引っぱり）をさせない
  const now = performance.now();
  const dt = Math.max(1, now - sw.lastT);
  sw.v = sw.mode === 'h' ? (t.clientX - sw.lastX) / dt : (t.clientY - sw.lastY) / dt;
  sw.lastX = t.clientX; sw.lastY = t.clientY; sw.lastT = now; sw.dx = dx; sw.dy = dy;
  const b = vbodyEl();
  if (!b) return;
  b.style.transition = 'none';
  if (sw.mode === 'v') { b.style.transform = `translateY(${dy}px)`; b.style.opacity = String(Math.max(0.35, 1 - dy / 900)); return; }
  // 端のカードでは、それ以上進めないことが分かるよう動きを小さくする
  const edge = (dx > 0 && viewerIndex <= 0) || (dx < 0 && viewerIndex >= viewerList.length - 1);
  b.style.transform = `translateX(${edge ? dx * 0.25 : dx}px)`;
}, { passive: false });
function swipeEnd() {
  const sw = swipe.st;
  swipe.st = null;
  if (!sw?.mode) return;
  $viewer.classList.remove('dragging');
  const b = vbodyEl();
  const back = () => { if (b) { b.style.transition = 'transform .2s ease-out, opacity .2s'; b.style.transform = ''; b.style.opacity = ''; } };
  if (sw.mode === 'v') {
    const limit = Math.min(140, $viewer.clientHeight * 0.18);
    if (sw.dy > limit || (sw.v > 0.45 && sw.dy > 50)) {
      if (b) { b.style.transition = 'transform .18s ease-in, opacity .18s'; b.style.transform = `translateY(${$viewer.clientHeight}px)`; b.style.opacity = '0'; }
      $viewer.dataset.swiped = '1';
      setTimeout(() => { if ($viewer.open) $viewer.close(); }, 180);
    } else back();
    return;
  }
  const w = $viewer.clientWidth;
  const limit = Math.min(90, w * 0.22);
  const step = (sw.dx < -limit || (sw.v < -0.45 && sw.dx < -40)) ? 1 : (sw.dx > limit || (sw.v > 0.45 && sw.dx > 40)) ? -1 : 0;
  const i = viewerIndex + step;
  if (!step || i < 0 || i >= viewerList.length) { back(); return; }
  if (b) { b.style.transition = 'transform .14s ease-in'; b.style.transform = `translateX(${step > 0 ? -w : w}px)`; }
  swipe.busy = true;
  setTimeout(() => { swipe.busy = false; }, 360);
  setTimeout(() => {
    viewerGo(step);
    const nb = vbodyEl();
    if (!nb) return;
    nb.style.transition = 'none';
    nb.style.transform = `translateX(${step > 0 ? w * 0.35 : -w * 0.35}px)`;
    nb.style.opacity = '0.4';
    requestAnimationFrame(() => requestAnimationFrame(() => { nb.style.transition = 'transform .18s ease-out, opacity .18s'; nb.style.transform = ''; nb.style.opacity = ''; }));
  }, 140);
}
$viewer.addEventListener('touchend', swipeEnd);
$viewer.addEventListener('touchcancel', swipeEnd);

/** 拡大画面で見せる範囲の縦横比（幅÷高さ）。2枚1組の片側は半分。画像の大きさが分からないときはカードの標準比 63:88 */
function viewerAspect(c, full) {
  const sz = c.image && c.imageSize;
  if (!sz?.w || !sz?.h) return 63 / 88;
  if (c.crop && !full) return c.crop === 'left' || c.crop === 'right' ? (sz.w / 2) / sz.h : sz.w / (sz.h / 2);
  return sz.w / sz.h;
}

let viewerFull = false;
function drawViewer(id, full = false) {
  if (viewerMode === 'box') { drawBoxViewer(id, full); return; }
  if (viewerMode === 'psa') { drawPsaViewer(id, full); return; }
  viewerFull = full;
  const c = fullCatalog.byId.get(id);
  const series = fullCatalog.series.find((s) => s.code === c.series);
  const pair = !!(c.image && c.crop);
  const zukan = viewerMode === 'zukan' || (viewerMode === 'wants' && !catalog.byId.has(id));
  // 画像は「使える画面の高さ（セーフエリアを除く）」と横幅の両方に収まる大きさにする（切り取らない）
  $viewer.innerHTML = `<div class="vbody">
    <div class="vimgwrap${c.image && c.crop && !full ? ` vcrop-${c.crop}` : ''}${full ? ' vfull' : ''}" style="--ar:${viewerAspect(c, full).toFixed(5)};--vreserve:${(zukan ? 128 : 140) + (c.variant ? 28 : 0) + (pair ? 50 : 0) + (zukan ? 0 : 46) + 52}px">${c.image ? imgHtml(c, { lazy: false, full, alt: c.name }) : faceHtml(c, true)}</div>
    ${c.image && c.crop ? `<button type="button" class="btn vpair" data-v="${full ? 'half' : 'full'}">${full ? `このカード（${esc(numLabel(c))}）だけを表示` : '2枚1組の全体を表示'}</button>` : ''}
    <div class="vinfo">
      <div class="t"><b>${esc(c.name)}</b><span>${esc(series.code)} ${esc(numLabel(c))}・${esc(c.rarity)}${c.variant ? `・${esc(c.variant)}` : ''}</span></div>
      ${zukan ? '' : qtyHtml(c, 'qty vqty')}
    </div>
    ${zukan ? '' : vsessionHtml(c)}
    ${vwantHtml(c)}
    <button type="button" class="btn vclosebar" data-v="close" data-test="vclose-top">× 閉じる</button>
    ${zukan ? '' : vpriceHtml(c)}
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
  if (e.target === $viewer || e.target.classList?.contains('vbody')) { $viewer.close(); return; } // 背景（カードの外側）のタップで閉じる
  const id = $viewer.dataset.id;
  if (e.target.closest('button[data-pact]') || e.target.closest('[data-v=pwant]')) return; // PSA10（別の処理）
  const bq = e.target.closest('button[data-bact]');
  if (bq) { boxCountAction(id, bq.dataset.bact); return; }
  const q = e.target.closest('button[data-act]');
  if (q) { countAction(id, q.dataset.act); return; }
  const b = e.target.closest('[data-v]');
  if (!b) return;
  if (b.dataset.v === 'close') $viewer.close();
  else if (b.dataset.v === 'want') toggleWant(id);
  else if (b.dataset.v === 'bphotodel') deleteUserPhoto(id);
  else if (b.dataset.v === 'period') { chartPeriod = b.dataset.p; drawViewer(id, viewerFull); }
  else if (b.dataset.v === 'addprice') recordPrice(id);
  else if (b.dataset.v === 'delprice') deletePrice(id, b.dataset.at, b.dataset.src);
  else if (b.dataset.v === 'full') drawViewer(id, true);
  else if (b.dataset.v === 'half') drawViewer(id, false);
  else if (b.dataset.v === 'prev') viewerGo(-1);
  else if (b.dataset.v === 'next') viewerGo(1);
});

// ---------- 拡大画面：買取相場・推移グラフ・価格の記録 ----------

let chartPeriod = '30';
const PERIODS = [['7', '7日間'], ['30', '30日間'], ['90', '90日間'], ['all', '全期間']];

function vpriceHtml(c) {
  const pi = priceInfo(state, feed, c.id);
  const n = countOf(state, c.id);
  const hist = priceHistory(state, feed, c.id);
  const mine = state.prices?.[c.id] ?? [];
  return `<section class="vprice" data-test="vprice">
    <div class="vp1"><span class="pl">買取相場</span><b class="pv" data-test="vprice-value">${pi ? yen(pi.p) : '相場未取得'}</b>${pi ? changeHtml(pi, true) : ''}</div>
    ${pi ? `<p class="note" data-test="vprice-src">取得元：${esc(pi.src)}・${feed && pi.src === feed.source ? `${esc(dd(pi.at))} の記録（最新取得相場。リアルタイム価格ではありません）` : `${esc(dt(pi.at))} に確認（自分で記録した価格）`}${pi.prev ? `<br>前回（同じ取得元）：${yen(pi.prev.p)}・${esc(feed && pi.src === feed.source ? dd(pi.prev.at) : dt(pi.prev.at))}` : ''}</p>` : '<p class="note">このカードの買取価格はまだ記録・取得されていません（0円とは別です）。</p>'}
    <p class="vev" data-test="vprice-eval">評価額（${n}枚 × 買取価格）<b>${pi ? yen(n * pi.p) : '－'}</b></p>
    <div class="seg vperiod" role="group" aria-label="グラフの期間">${PERIODS.map(([p, l]) => `<button type="button" data-v="period" data-p="${p}" aria-pressed="${chartPeriod === p}">${l}</button>`).join('')}</div>
    ${chartHtml(hist, chartPeriod)}
    ${hist.length ? `<details class="vhist"><summary>価格の記録（${hist.length}件）</summary><ul>${[...hist].reverse().map((r) => `<li><span>${esc(dt(r.at))}</span><span>${esc(r.src)}</span><b>${yen(r.p)}</b>${mine.some((m) => m.at === r.at && m.src === r.src) ? `<button type="button" class="btn small" data-v="delprice" data-at="${esc(r.at)}" data-src="${esc(r.src)}" aria-label="この記録を削除">削除</button>` : ''}</li>`).join('')}</ul></details>` : ''}
    <button type="button" class="btn" data-v="addprice">買取価格を記録する</button>
  </section>`;
}

/**
 * 価格推移グラフ（実際に取得・記録した価格だけを結ぶ。間の価格は作らない）。
 * 期間内の記録が2件未満なら「履歴蓄積中」
 */
function chartHtml(hist, period) {
  const now = Date.now();
  const from = period === 'all' ? -Infinity : now - Number(period) * 86400000;
  const pts = hist.filter((r) => Date.parse(r.at) >= from);
  if (pts.length < 2) return `<p class="chartnone" data-test="chart-none">履歴蓄積中（この期間の記録 ${pts.length} 件）</p>`;
  const W = 320, H = 140, L = 46, R = 8, T = 10, B = 22;
  const xs = pts.map((r) => Date.parse(r.at));
  const ys = pts.map((r) => r.p);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), yMin = Math.min(...ys), yMax = Math.max(...ys);
  const pad = yMax === yMin ? Math.max(1, yMax * 0.1) : (yMax - yMin) * 0.1;
  const lo = Math.max(0, yMin - pad), hi = yMax + pad;
  const X = (x) => L + (x1 === x0 ? (W - L - R) / 2 : ((x - x0) / (x1 - x0)) * (W - L - R));
  const Y = (y) => T + (1 - (y - lo) / (hi - lo)) * (H - T - B);
  // 取得元ごとに線を分ける（違う取得元の価格をつながない）
  const bySrc = {};
  for (const r of pts) (bySrc[r.src] ??= []).push(r);
  const lines = Object.entries(bySrc).map(([src, rs], i) => `<g class="ln ln${i % 3}"><polyline points="${rs.map((r) => `${X(Date.parse(r.at)).toFixed(1)},${Y(r.p).toFixed(1)}`).join(' ')}" fill="none"/>${rs.map((r) => `<circle cx="${X(Date.parse(r.at)).toFixed(1)}" cy="${Y(r.p).toFixed(1)}" r="3"><title>${esc(src)} ${esc(dt(r.at))} ${yen(r.p)}</title></circle>`).join('')}</g>`).join('');
  const d = (t) => { const x = new Date(t); return `${x.getMonth() + 1}/${x.getDate()}`; };
  const k = (v) => (v >= 10000 ? `${Math.round(v / 1000) / 10}万` : fmt(Math.round(v)));
  return `<figure class="chart" data-test="chart" data-points="${pts.length}">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="買取価格の推移（${pts.length}件）">
      <line class="ax" x1="${L}" y1="${T}" x2="${L}" y2="${H - B}"/><line class="ax" x1="${L}" y1="${H - B}" x2="${W - R}" y2="${H - B}"/>
      <text x="${L - 4}" y="${Y(yMax) + 4}" text-anchor="end">${k(yMax)}</text><text x="${L - 4}" y="${Y(yMin) + 4}" text-anchor="end">${k(yMin)}</text>
      <text x="${L}" y="${H - 6}">${d(x0)}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${d(x1)}</text>
      ${lines}
    </svg>
    <figcaption class="note">${Object.keys(bySrc).map((s, i) => `<span class="lg lg${i % 3}">●</span>${esc(s)}`).join('　')}（実際に取得・記録した価格だけを表示）</figcaption>
  </figure>`;
}

/** 自分で確認した買取価格を記録する（推測では入力しない：お店で確認した1枚あたりの買取価格） */
function recordPrice(id) {
  const isBox = BOX_ID_RE.test(id);
  const isPsa = PSA_ID_RE.test(id);
  const c = isBox ? boxCatalog.byId.get(id) : isPsa ? psaCatalog.byId.get(id) : catalog.byId.get(id);
  let lastSrc = '';
  try { lastSrc = localStorage.getItem('pcc-last-price-src') ?? ''; } catch {}
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const srcs = [...new Set(Object.values(state.prices ?? {}).flat().map((r) => r.src))];
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.innerHTML = `<form method="dialog" class="dlg" novalidate><h2>買取価格を記録</h2>
      <p class="note">${isBox ? `${esc(c.name)}（シュリンク付き未開封BOX）` : isPsa ? `PSA10（グレード10の鑑定品）${esc(c.numberLabel)} ${esc(c.name)}${c.variant ? `・${esc(c.variant)}` : ''}` : `${esc(numLabel(c))} ${esc(c.name)}（${esc(c.rarity)}${c.variant ? `・${esc(c.variant)}` : ''}）`}</p>
      <label class="fld">${isBox ? '1箱あたりの買取価格（円）' : '1枚あたりの買取価格（円）'}<input type="text" id="pp" inputmode="numeric" autocomplete="off" maxlength="12" placeholder="例 1800"></label>
      <label class="fld">取得元（お店・サイトの名前）<input type="text" id="ps" maxlength="40" autocomplete="off" list="pslist" value="${esc(lastSrc)}" placeholder="例 カードラッシュ"></label>
      <datalist id="pslist">${srcs.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <label class="fld">確認した日時<input type="datetime-local" id="pt" value="${now}"></label>
      <p class="warn hidden" id="perr" role="alert"></p>
      <p class="note">お店やサイトで<b>実際に確認した買取価格</b>だけを入力してください（販売価格・出品価格・取引価格は入力しない）。このカードと同じシリーズ・番号・レアリティの価格かを確かめてください。記録はこの端末の中だけに保存されます。</p>
      <div class="btns"><button class="btn" value="cancel">キャンセル</button><button class="btn primary" value="ok">記録する</button></div></form>`;
    const $p = dlg.querySelector('#pp'), $s = dlg.querySelector('#ps'), $t = dlg.querySelector('#pt'), $e = dlg.querySelector('#perr');
    const fail = (m, el) => { $e.textContent = m; $e.classList.remove('hidden'); el.focus(); };
    dlg.querySelector('form').addEventListener('submit', (e) => {
      e.preventDefault();
      if (e.submitter?.value === 'cancel') { dlg.close(); return; }
      const p = parsePrice($p.value);
      if (p === null) return fail(`「${$p.value.slice(0, 12)}」は登録できません。0円以上の整数で入力してください（マイナス・小数は不可）。`, $p);
      const src = $s.value.trim();
      if (!src) return fail('取得元（お店・サイトの名前）を入力してください。', $s);
      const at = Date.parse($t.value);
      if (Number.isNaN(at)) return fail('確認した日時を入力してください。', $t);
      if (at > Date.now() + 5 * 60000) return fail('未来の日時は記録できません。', $t);
      try {
        if (isBox) setBoxes(addPrice(B(), id, { p, at: new Date(at).toISOString(), src }));
        else if (isPsa) setPsa(addPrice(P(), id, { p, at: new Date(at).toISOString(), src }));
        else state = addPrice(state, id, { p, at: new Date(at).toISOString(), src });
      } catch (err) {
        return fail(err.message, $p);
      }
      try { localStorage.setItem('pcc-last-price-src', src); } catch {}
      persist();
      dlg.close();
      toast(`買取価格 ${yen(p)} を記録しました`);
      afterPriceChange(id);
    });
    dlg.addEventListener('close', () => { resolve(); dlg.remove(); }, { once: true });
    document.body.appendChild(dlg);
    dlg.showModal();
    $p.focus({ preventScroll: true });
  });
}

async function deletePrice(id, at, src) {
  const ok = await confirmDialog({ title: 'この記録を削除しますか？', body: `<p>${esc(dt(at))}・${esc(src)} の買取価格の記録を削除します。</p>`, ok: '削除する', danger: true });
  if (!ok) return;
  if (BOX_ID_RE.test(id)) setBoxes(removePrice(B(), id, at, src));
  else if (PSA_ID_RE.test(id)) setPsa(removePrice(P(), id, at, src));
  else state = removePrice(state, id, at, src);
  persist();
  afterPriceChange(id);
}

function afterPriceChange(id) {
  if (BOX_ID_RE.test(id)) { updateBoxCell(id); updateBoxHead(); if ($viewer.open) drawViewer(id, viewerFull); return; }
  if (PSA_ID_RE.test(id)) { updatePsaCell(id); updatePsaHead(); if ($viewer.open) drawViewer(id, viewerFull); return; }
  updateCell(id);
  updateListHead();
  if ($viewer.open) drawViewer(id, viewerFull);
}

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
  // 閉じる（‹）で、開く前の画面（検索・絞り込み・スクロール位置もそのまま）に戻る
  $back.classList.remove('hidden');
  $back.setAttribute('href', settingsReturn?.hash ?? '#/');
  $back.setAttribute('aria-label', '保存・設定を閉じて元の画面に戻る');
  const t = totals(catalog, state);
  const imgCount = catalog.series.reduce((n, s) => n + s.cards.filter((c) => c.image).length, 0);
  const hasImages = imgCount > 0 && imageMode === 'local';
  // 画像の取り込み：カード画像・パック写真・ホーム画面のアイコンは同じ画像パックに入っているので、取り込み場所は1か所だけ
  const cardTypes = catalog.series.reduce((n, s) => n + s.cards.length, 0);
  const cardsShown = packInfo ? imgCount : 0;
  // コレクションのシリーズのパック写真だけを数える（図鑑だけのシリーズは「図鑑の画像」の表で確認）
  const pkgTotal = catalog.series.filter((s) => rawImagePaths.series[fullCatalog.series.findIndex((x) => x.code === s.code)]?.package).length;
  const pkgShown = packInfo ? catalog.series.filter((s) => s.package).length : 0;
  const iosSafari = isIOS() && !isStandalone();
  const mark = (ok) => (ok ? '<span class="ok">✓</span>' : '<span class="pend">－</span>');
  const packSection = imageMode !== 'import' ? '' : `
    <section class="panel" data-test="imports">
      <h2>画像の取り込み</h2>
      <div id="drivebox" data-test="drive">${driveBoxHtml()}</div>
      <h3 class="subh">ファイルから手動で取り込む</h3>
      <p>画像パック「<b>ポケモンカード画像集.pccpack</b>」を選ぶだけで、カード画像・パック写真・ホーム画面のアイコンを<b>まとめて</b>取り込みます。</p>
      ${iosSafari ? '<p class="warn" data-test="ios-safari-warn">iPhoneのSafariで開いています。Safariとホーム画面のアプリは保存場所が別なので、ここでは<b>ホーム画面のアイコンだけ</b>を設定します。画像は「ホーム画面に追加」したアプリの中で、同じボタンから取り込んでください。</p>' : ''}
      <div class="btns"><label class="btn primary wide" for="packfile" data-test="packbtn">画像をまとめて取り込む</label>
        <input type="file" id="packfile" class="sr"></div>
      <p id="packstate" class="progress-line">${packInfo
        ? `<span class="ok">✓ 取り込み済み：${fmt(packInfo.count)} ファイル（約${(packInfo.bytes / 1024 / 1024).toFixed(0)}MB）</span>`
        : '画像はまだ取り込まれていません（カードは番号・名前で表示中）'}</p>
      <div class="bar"><span id="packbar" style="width:${packInfo ? 100 : 0}%"></span></div>
      ${packInfo && (cardsShown < cardTypes || pkgShown < pkgTotal) ? `<p class="warn" data-test="packmissing">新しく追加されたカードの画像が、まだ取り込まれていません（${fmt(cardTypes - cardsShown)} 種類）。上のボタンで「<b>ポケモンカード画像集_追加分.pccpack</b>」（追加分だけ・軽い）か「ポケモンカード画像集.pccpack」（全部）を選んでください。取り込み済みの画像・所持枚数・価格はそのままです。</p>` : ''}
      <ul class="pkstat" data-test="pkstat">
        <li data-k="cards">${mark(cardsShown === cardTypes)}カード画像<b>${fmt(cardsShown)} / ${fmt(cardTypes)} 種類</b></li>
        <li data-k="pkg">${mark(pkgShown === pkgTotal && pkgTotal > 0)}パック写真<b>${pkgShown} / ${pkgTotal} 枚</b></li>
        <li data-k="icon">${mark(!!customIcon)}ホーム画面のアイコン<b>${customIcon ? '5サイズ 設定済み' : '標準のアイコン'}</b><img src="${esc(customIcon?.['apple-touch-icon'] ?? 'icons/apple-touch-icon.png')}" alt="" width="32" height="32"></li>
      </ul>
      <details class="more"><summary>くわしい説明</summary>
        <p class="note">取り込んだ画像はこの端末の中だけに保存され、通信なしで表示できます。もう一度取り込んでも、所持データは変わりません。</p>
        <p class="note">ホーム画面のアイコンは「ホーム画面に追加」したときに決まります。すでに追加している場合は、いったん削除して追加し直すと変わります。<b>iPhoneでは、ホーム画面のアプリを削除するとその中の所持データと画像も消える</b>ので、先に「バックアップを保存」してください。</p>
        <p class="note">画像は公式サイトのものです。この端末で個人的に楽しむためだけに使い、画像パックをほかの人に渡したり、公開したりしないでください。</p>
        ${packInfo ? '<div class="btns"><button class="btn danger" id="packdelete">取り込んだ画像を削除</button></div>' : ''}
      </details>
    </section>`;
  const unofficial = catalog.series.reduce((n, s) => n + s.cards.filter((c) => c.official === false).length, 0);
  $main.innerHTML = `
    ${packSection}
    <section class="panel" data-test="prices">
      <h2>買取相場（毎日自動更新）</h2>
      ${hasPriceKey
        ? '<p class="progress-line" data-test="autokey"><span class="ok">✓ 自動更新：設定済み（この端末）</span><br>アプリを開くたびに、毎日クラウドで取得した最新の買取相場を自動で反映します。</p>'
        : `<div class="keybox" data-test="keysetup"><p><b>初回だけ</b>：自動更新の合言葉（24文字）を入力してください。以後は何も操作しなくても、アプリを開くたびに最新の買取相場が反映されます。${isIOS() && !isStandalone() ? '<br><b>iPhoneでは、ホーム画面に追加したアプリの中で入力してください</b>（Safariとは保存場所が別です）。' : ''}</p>
          <label class="fld">合言葉<input type="text" id="pricekey" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"></label>
          <p class="warn hidden" id="pricekeyerr" role="alert"></p>
          <div class="btns"><button class="btn primary wide" id="pricekeyset">設定する</button></div></div>`}
      <p id="pricestate" class="progress-line">${feedStateHtml()}</p>
      <div class="bar"><span id="pricebar" style="width:100%"></span></div>
      <p class="note">買取相場は<b>買取価格</b>（お店がカードを買い取る価格）だけを使います。販売価格・出品価格・取引価格は使いません。価格のないカードは「相場未取得」と表示し、0円としては数えません。</p>
      <p class="note">相場はクラウド（GitHub Actions）が毎日取得し、<b>暗号化</b>してこのアプリのサイトに置いています。合言葉を入力した端末だけが読めます（合言葉はこの端末の中だけに保存し、送信しません）。取得できなかったときは前回の価格をそのまま使います。</p>
      <p class="note">カードの拡大画面の「買取価格を記録する」で、お店で確認した買取価格をこの端末に記録できます（記録 <b data-test="own-prices">${Object.values(state.prices ?? {}).reduce((n, l) => n + l.length, 0)}</b> 件）。記録はバックアップに含まれます。</p>
      <details class="more"><summary>そのほかの方法</summary>
        <div class="btns"><button class="btn" id="pricefetch">今すぐ最新相場を確認</button>
          <label class="btn" for="pricefile" data-test="pricefile-btn">相場ファイルを取り込む</label>
          <input type="file" id="pricefile" accept="application/json,.json" class="sr">
          ${hasPriceKey ? '<button class="btn danger" id="pricekeyclear">この端末の合言葉を削除</button>' : ''}</div>
        <p class="note">ふだんは操作不要です（アプリを開いたとき・開いている間は1時間ごとに自動で確認します）。「相場ファイルを取り込む」はPCで作った相場ファイル（ポケモンカード相場.json）を使う場合だけ。</p>
      </details>
    </section>
    <section class="panel" data-test="zimages">
      <h2>図鑑の画像（シリーズ別）</h2>
      <p class="note">図鑑の画像パック（例：ポケモンカード図鑑_M1L_メガブレイブ.pccpack）も、上の「画像をまとめて取り込む」から取り込めます。必要なシリーズだけ取り込めます。</p>
      ${zukanImageTableHtml()}
    </section>
    ${psaSettingsHtml()}
    ${boxSettingsHtml()}
    <section class="panel">
      <h2>カード登録履歴</h2>
      <p class="note">「今回の登録を終了する」で保存した登録の記録：<b data-test="histcount">${(state.history ?? []).length}</b> 件${sessionStats(state).changedTypes ? '（ほかに登録途中の内容があります）' : ''}</p>
      <div class="btns"><a class="btn" href="#/history" data-test="histbtn">登録履歴を見る</a>${sessionStats(state).changedTypes ? '<a class="btn" href="#/session">今回の登録を見る</a>' : ''}</div>
    </section>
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
      <p class="note" data-test="policylinks"><a href="privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>｜<a href="terms.html" target="_blank" rel="noopener">利用規約</a></p>
    </section>
  `;
  $main.querySelector('#export').addEventListener('click', doExport);
  $main.querySelector('#exportv1')?.addEventListener('click', doExportV1);
  $main.querySelector('#importfile').addEventListener('change', doImport);
  $main.querySelector('#clear').addEventListener('click', doClear);
  $main.querySelector('#cacheimgs')?.addEventListener('click', cacheAllImages);
  $main.querySelector('#packfile')?.addEventListener('change', importPack);
  bindDriveBox();
  $main.querySelectorAll('[data-zdel]').forEach((b) => b.addEventListener('click', () => deleteZukanImages(b.dataset.zdel)));
  fillZukanSizes();
  fillBoxSize();
  fillUserPhotoSize();
  $main.querySelector('#bimgdel')?.addEventListener('click', deleteBoxImages);
  $main.querySelector('#bminedel')?.addEventListener('click', deleteAllUserPhotos);
  $main.querySelector('#packdelete')?.addEventListener('click', deletePack);
  $main.querySelector('#pricefetch').addEventListener('click', () => refreshFeed(true));
  $main.querySelector('#pricefile').addEventListener('change', importPriceFile);
  $main.querySelector('#pricekeyset')?.addEventListener('click', setPriceKey);
  $main.querySelector('#pricekeyclear')?.addEventListener('click', clearPriceKey);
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
    parsed = parseBackup(await file.text(), fullCatalog);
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
      <p>買取価格の記録：${parsed.prices ? `<b data-test="bkprices">${parsed.priceCount}</b> 件（この端末の記録と置き換えます）` : 'なし（この端末の記録はそのまま残します）'}</p>
      <p>カード登録履歴：${parsed.history ? `<b data-test="bkhistory">${parsed.history.length}</b> 件（この端末の履歴と置き換えます）` : 'なし（この端末の履歴はそのまま残します）'}${parsed.session ? '・登録途中の状態あり' : ''}</p>
      <p>BOXコレクション：${parsed.boxes ? `<b data-test="bkboxes">${Object.keys(parsed.boxes.counts).length}</b> 種類・計 ${Object.values(parsed.boxes.counts).reduce((a, n) => a + n, 0)} 箱・BOX登録履歴 ${parsed.boxes.history.length} 件（この端末のBOXデータと置き換えます）` : 'なし（この端末のBOXデータはそのまま残します）'}</p>
      <p>PSA10コレクション：${parsed.psa10 ? `<b data-test="bkpsa">${Object.keys(parsed.psa10.counts).length}</b> 種類・計 ${Object.values(parsed.psa10.counts).reduce((a, n) => a + n, 0)} 枚・ほしいカード ${Object.keys(parsed.psa10.wants).length} 種類・PSA10登録履歴 ${parsed.psa10.history.length} 件（この端末のPSA10データと置き換えます）` : 'なし（この端末のPSA10データはそのまま残します）'}</p>
      <p class="note">自分で登録したBOX写真はバックアップに含まれません（この端末の写真はそのまま残ります）。</p>
      <p>ほしいカード：${parsed.wants ? `<b data-test="bkwants">${Object.keys(parsed.wants).length}</b> 種類（この端末の登録と置き換えます）${parsed.wantsSkipped ? `<br><small>図鑑にないカード・正しくない記録 ${parsed.wantsSkipped} 件は読み込みません</small>` : ''}` : 'なし（この端末の登録はそのまま残します）'}</p>
      <p class="warn">現在の所持データ（${cur.owned} 種類・計 ${cur.copies} 枚）は、このバックアップの内容に置き換わります。</p>`,
    ok: '復元する',
    danger: true,
  });
  if (!ok) return;
  await store.keepHistory(state, 'restore');
  // 登録履歴は、バックアップにあれば置き換え、なければこの端末の履歴を残す。登録途中の状態はバックアップのもの（なければ新しく始める）
  state = { ...parsed.state, prices: parsed.prices ?? state.prices ?? {}, history: parsed.history ?? state.history ?? [], session: parsed.session ?? null, collectionAdds: parsed.collectionAdds ?? state.collectionAdds ?? [], wants: parsed.wants ?? state.wants ?? {}, boxes: parsed.boxes ?? state.boxes ?? emptyBoxes(), psa10: parsed.psa10 ?? state.psa10 ?? emptyPsa(), updatedAt: state.updatedAt };
  // ほしいカード：旧形式（記録なし）ならこの端末の星を残す。所持済みのカードの星もそのまま（所持枚数とは独立）
  refreshCatalog();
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
  state = applyCounts(state, clearOwned(state, catalog));
  await persist();
  toast('所持データをすべて解除しました');
  renderSettings();
}

// ---------- 図鑑（Ver.1.9.0）：シリーズ別にカードを鑑賞する（所持枚数・相場・登録は表示しない） ----------

let zukanQuery = '';
const zfilters = {};
const dateJa = (d) => (d ? `${Number(d.slice(0, 4))}年${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日` : '発売日未確認');
const zukanSorted = () => [...fullCatalog.series].sort((a, b) => compareSeriesCode(a.code, b.code));
const inCollection = (code) => catalog.series.some((s) => s.code === code);
/** シリーズの画像の状況（この端末で表示できるカード画像の数） */
const zukanImages = (s) => s.cards.filter((c) => c.image).length;

function renderZukanHome() {
  $title.textContent = '図鑑';
  $back.classList.add('hidden');
  const eras = fullCatalog.eras?.length ? fullCatalog.eras : [{ id: 'MEGA', name: 'MEGA' }];
  const q = normalize(zukanQuery);
  const hit = (s) => !q || normalize(`${s.code} ${s.name}`).includes(q);
  const total = fullCatalog.series.reduce((n, s) => n + s.cards.length, 0);
  const groups = eras.map((e) => [e, zukanSorted().filter((s) => (s.era ?? 'MEGA') === e.id && hit(s))]);
  const other = zukanSorted().filter((s) => !eras.some((e) => e.id === (s.era ?? 'MEGA')) && hit(s));
  if (other.length) groups.push([{ id: 'other', name: 'そのほか' }, other]);
  $main.innerHTML = `
    <section class="panel zhead">
      <p class="note">収録 <b data-test="zseries">${fullCatalog.series.length}</b> シリーズ・<b data-test="zcards">${fmt(total)}</b> 種類。シリーズを選ぶと、カードを番号順に見られます（所持枚数・相場は表示しません）。</p>
      <input id="zq" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="シリーズ名・コードで検索" aria-label="シリーズ名・コードで検索" value="${esc(zukanQuery)}">
    </section>
    ${wantEntryHtml('zukan')}
    <div id="zgroups">${zukanGroupsHtml(groups)}</div>`;
  $main.querySelector('#zq').addEventListener('input', (e) => {
    zukanQuery = e.target.value;
    const qq = normalize(zukanQuery);
    const h2 = (s) => !qq || normalize(`${s.code} ${s.name}`).includes(qq);
    const g2 = eras.map((er) => [er, zukanSorted().filter((s) => (s.era ?? 'MEGA') === er.id && h2(s))]);
    $main.querySelector('#zgroups').innerHTML = zukanGroupsHtml(g2);
  });
}

function zukanGroupsHtml(groups) {
  const shown = groups.filter(([, list]) => list.length);
  if (!shown.length) return '<p class="empty" data-test="zempty">該当するシリーズはありません</p>';
  return shown.map(([e, list]) => `<section class="zera" data-era="${esc(e.id)}">
      <h2 class="zera-h">${esc(e.name)}${e.note ? `<small>${esc(e.note)}</small>` : ''}<small>${list.length} シリーズ</small></h2>
      <div class="series-list zlist">${list.map((s) => {
        const n = zukanImages(s);
        return `<a class="series zseries" href="#/zukan/${encodeURIComponent(s.code)}" data-zseries="${esc(s.code)}">
          <div class="pkg">${s.package ? `<img src="${esc(s.package)}" alt="${esc(s.name)} パッケージ" loading="lazy">` : pkgFaceHtml(s)}</div>
          <div class="info">
            <span class="code">${esc(s.code)}</span>${inCollection(s.code) ? '<span class="zin">コレクション管理中</span>' : ''}
            <div class="name">${esc(s.name)}</div>
            <div class="note sub">${esc(dateJa(s.releaseDate))}発売・<b data-test="zcount">${s.cards.length}</b> 種類</div>
            <div class="note sub" data-test="zimg">画像 ${n === s.cards.length ? `<span class="ok">✓ ${n} / ${s.cards.length}</span>` : `${n} / ${s.cards.length}`}</div>
            ${seriesWantHtml(s)}
          </div>
          <span class="chev" aria-hidden="true">›</span>
        </a>`;
      }).join('')}</div>
    </section>`).join('');
}

function renderZukanList(code) {
  const s = fullCatalog.series.find((x) => x.code === code);
  const f = (zfilters[code] ??= { rarity: '', q: '', want: false });
  $title.textContent = `図鑑：${s.name}`;
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/zukan');
  const rarities = raritiesOf(s.cards, fullCatalog.rarityOrder ?? []);
  if (f.rarity && !rarities.includes(f.rarity)) f.rarity = '';
  const n = zukanImages(s);
  const inCol = inCollection(code);
  $main.innerHTML = `
    <section class="panel zinfo">
      <div class="zinfo-row"><span class="code">${esc(s.code)}</span><b>${esc(s.name)}</b></div>
      <p class="note">${esc(dateJa(s.releaseDate))}発売${s.releaseNote ? `（${esc(s.releaseNote)}）` : ''}・<b data-test="zcount">${s.cards.length}</b> 種類・画像 <span data-test="zimg">${n} / ${s.cards.length}</span></p>
      ${inCol
        ? `<p class="note zinnote" data-test="zincol">このシリーズはコレクションで管理しています。<a href="#/s/${encodeURIComponent(code)}">コレクションで開く ›</a></p>`
        : `<button type="button" class="btn primary wide" id="zadd" data-test="zadd">コレクションに追加する</button>`}
    </section>
    <div class="controls zcontrols">
      <div class="row2">
        <select id="zrarity" aria-label="レアリティで絞り込み">
          <option value="">全レアリティ</option>
          ${rarities.map((r) => `<option value="${esc(r)}"${f.rarity === r ? ' selected' : ''}>${esc(rarityLabel(r))}（${s.cards.filter((c) => c.rarity === r).length}）</option>`).join('')}
        </select>
        <input id="zq2" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="カード名・番号で検索" aria-label="カード名・番号で検索" value="${esc(f.q)}">
      </div>
      <div class="chips"><button type="button" id="zwantf" class="chip wchip" data-code="${esc(code)}" aria-pressed="${!!f.want}" data-test="zwantf">${wantLabel(s.cards)}</button></div>
    </div>
    <p class="resultinfo" id="zinfo"></p>
    <div class="zgrid" id="zgrid"></div>`;
  const $grid = $main.querySelector('#zgrid');
  const draw = () => {
    // 所持枚数は使わない（図鑑は鑑賞用）。ほしいカードの記録だけを使う
    const list = filterCards(s.cards, { ...emptyState(), wants: f.want ? state.wants : {} }, { rarity: f.rarity, q: f.q, want: f.want });
    viewerList = list.map((c) => c.id);
    $main.querySelector('#zinfo').textContent = `${list.length} 種類を表示中（全 ${s.cards.length} 種類）`;
    $grid.innerHTML = list.length ? list.map(zcellHtml).join('') : '<p class="empty">該当するカードはありません</p>';
  };
  draw();
  $main.querySelector('#zrarity').addEventListener('change', (e) => { f.rarity = e.target.value; draw(); });
  $main.querySelector('#zq2').addEventListener('input', (e) => { f.q = e.target.value; draw(); });
  $main.querySelector('#zwantf').addEventListener('click', (e) => {
    f.want = !f.want;
    e.currentTarget.setAttribute('aria-pressed', String(f.want));
    draw();
  });
  $grid.addEventListener('click', (e) => {
    const w = e.target.closest('[data-want]');
    if (w) { toggleWant(w.dataset.want); return; } // 星：拡大画面は開かない
    const b = e.target.closest('[data-zid]');
    if (b) openViewer(b.dataset.zid, 'zukan');
  });
  $main.querySelector('#zadd')?.addEventListener('click', () => addToCollectionFlow(code));
}

/** 図鑑のカード：画像の右上に星（すべてのカード）。所持枚数・チェックマークは表示しない */
function zcellHtml(c) {
  const label = `${numLabel(c)} ${c.name}（${c.rarity}）`;
  return `<div class="zcell${isWanted(state, c.id) ? ' want' : ''}" data-zid="${esc(c.id)}">
    <button type="button" class="zzoom" aria-label="${esc(label)} を拡大表示">
    <div class="img">${c.image ? imgHtml(c) : faceHtml(c)}</div>
    <div class="zmeta"><span>${esc(numLabel(c))}</span><span class="rar">${esc(c.rarity)}</span></div>
    <div class="zname">${esc(c.name)}</div>
    </button>
    <span class="wslot">${wstarHtml(c, false)}</span>
  </div>`;
}

/** 図鑑のカード1枚だけを書き換える（スクロール位置はそのまま） */
function updateZcell(id) {
  const el = $main.querySelector(`.zcell[data-zid="${CSS.escape(id)}"]`);
  const c = fullCatalog.byId.get(id);
  if (el && c) el.outerHTML = zcellHtml(c);
}

/** 図鑑のシリーズをコレクションに追加する（確認してから。新しいカードは0枚） */
async function addToCollectionFlow(code) {
  const s = fullCatalog.series.find((x) => x.code === code);
  if (!canAddToCollection(fullCatalog, state, code)) { toast('このシリーズはすでにコレクションで管理しています'); return; }
  const ok = await confirmDialog({
    title: `「${s.name}」をコレクションに追加しますか？`,
    body: `<p>${esc(s.code)} ${esc(s.name)}の <b>${s.cards.length}</b> 種類を、コレクション（所持枚数の管理）の対象にします。</p>
      <ul class="endlist"><li>新しいカードの所持枚数は 0枚から始まります（ほかのシリーズの所持枚数は変わりません）。</li>
      <li>図鑑の画像をそのまま使います（取り込み直しは不要です）。</li>
      <li>コレクションの全種類数・コンプリート率などの集計に、このシリーズが加わります。</li>
      <li>買取相場の自動取得の対象には、まだ入っていません（取得できる場合だけ表示します）。</li></ul>`,
    ok: 'コレクションに追加する',
  });
  if (!ok) return;
  state = addSeriesToCollection(state, fullCatalog, code);
  refreshCatalog();
  await persist();
  toast(`「${s.name}」をコレクションに追加しました`);
  renderZukanList(code);
}

/** 保存・設定：シリーズ別の画像の状況（取り込み済みの数・この端末の保存容量）。図鑑だけのシリーズは画像を削除できる */
function zukanImageTableHtml() {
  return `<table class="htable ztable" data-test="ztable"><thead><tr><th>シリーズ</th><th>画像</th><th>容量</th><th></th></tr></thead><tbody>
    ${zukanSorted().map((s) => {
      const n = zukanImages(s);
      const del = imageMode === 'import' && !inCollection(s.code) && (n > 0 || s.package);
      return `<tr data-zrow="${esc(s.code)}"><td>${esc(s.code)} ${esc(s.name)}${inCollection(s.code) ? '<br><small>コレクション</small>' : '<br><small>図鑑のみ</small>'}</td>
        <td>${n} / ${s.cards.length}${s.package ? '<br><small>写真 ✓</small>' : '<br><small>写真 －</small>'}</td>
        <td data-zsize="${esc(s.code)}">${imageMode === 'import' ? '…' : '－'}</td>
        <td>${del ? `<button type="button" class="btn small danger" data-zdel="${esc(s.code)}">削除</button>` : ''}</td></tr>`;
    }).join('')}
  </tbody></table>`;
}

/** シリーズの画像の場所（カード画像・パック写真）。2枚1組で同じ画像を使うカードは1回だけ数える */
function seriesImagePaths(code) {
  const raw = rawImagePaths.series[fullCatalog.series.findIndex((s) => s.code === code)];
  return raw ? [...new Set([raw.package, ...raw.cards].filter(Boolean))] : [];
}

/** この端末に保存した画像の容量（シリーズ別）。取り込むときに付けた大きさの記録から数える */
async function fillZukanSizes() {
  if (imageMode !== 'import' || !('caches' in window)) return;
  try {
    const cache = await caches.open(IMAGE_CACHE);
    for (const s of zukanSorted()) {
      const cell = $main.querySelector(`[data-zsize="${CSS.escape(s.code)}"]`);
      if (!cell) return;
      let bytes = 0;
      for (const p of seriesImagePaths(s.code)) {
        const r = await cache.match(new URL(p, location.href).href);
        if (r) bytes += Number(r.headers.get('Content-Length')) || 0;
      }
      cell.textContent = bytes ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : '0MB';
    }
  } catch {}
}

/** 図鑑だけのシリーズの画像を、この端末から削除する（コレクションで使っている画像は消さない） */
async function deleteZukanImages(code) {
  const s = fullCatalog.series.find((x) => x.code === code);
  if (!s || inCollection(code)) return;
  const used = new Set(catalog.series.flatMap((x) => seriesImagePaths(x.code)));
  const paths = seriesImagePaths(code).filter((p) => !used.has(p));
  const ok = await confirmDialog({
    title: `「${s.name}」の画像を削除しますか？`,
    body: `<p>この端末に保存した ${esc(s.code)} ${esc(s.name)} の画像（最大 ${paths.length} ファイル）を削除します。カード情報・所持枚数・ほかのシリーズの画像は消えません。</p><p class="note">あとで図鑑の画像パックを取り込めば、また表示できます。</p>`,
    ok: '削除する',
    danger: true,
  });
  if (!ok) return;
  const cache = await caches.open(IMAGE_CACHE);
  for (const p of paths) await cache.delete(new URL(p, location.href).href);
  forgetDriveSync('zukan');
  toast(`「${s.name}」の画像を削除しました`);
  setTimeout(() => location.reload(), 500);
}

// ---------- ほしいカード一覧（Ver.1.9.2）：コレクション・図鑑を問わず、星を付けたカードをまとめて表示 ----------

const wf = { q: '', series: '', rarity: '', sort: 'series', own: 'all' };
const WSORTS = [['series', 'シリーズ順'], ['number', 'カード番号順'], ['high', '買取価格が高い順'], ['low', '買取価格が安い順'], ['new', '登録が新しい順'], ['old', '登録が古い順']];
/** 入口（コレクション or 図鑑）。戻るボタンと下のタブの表示に使う */
let wantsFrom = 'home';
let wantsScrollY = 0;
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-from]');
  if (a) wantsFrom = a.dataset.from === 'zukan' ? 'zukan' : 'home';
});

/** ほしいカード一覧の1枚：画像・金色の枠と星・シリーズコード・番号・名前・レアリティ・買取相場 */
function wcellHtml(c) {
  const pi = priceInfo(state, feed, c.id);
  const label = `${c.series} ${numLabel(c)} ${c.name}（${c.rarity}）`;
  return `<div class="zcell wcell" data-wid="${esc(c.id)}">
    <button type="button" class="zzoom" aria-label="${esc(label)} を拡大表示">
    <div class="img">${c.image ? imgHtml(c) : faceHtml(c)}</div>
    <div class="zmeta"><span><b class="wcode">${esc(c.series)}</b> ${esc(numLabel(c))}</span><span class="rar">${esc(c.rarity)}</span></div>
    <div class="zname">${esc(c.name)}</div>
    <div class="wprice${pi ? '' : ' nop'}" data-test="wprice">${pi ? `買取 <b>${yen(pi.p)}</b>` : '相場未取得'}</div>
    <div class="wown${countOf(state, c.id) ? ' on' : ''}" data-test="wown">所持 <b>${fmt(countOf(state, c.id))}</b>枚</div>
    </button>
    <span class="wslot">${wstarHtml(c, false)}</span>
  </div>`;
}

/** 合計の欄（全体・シリーズ別で共通） */
function wantSumHtml(st) {
  return `<span class="wsum">買取相場合計 <b data-k="sum">${st.priced ? yen(st.sum) : '－'}</b></span>
    <span class="wsub">価格取得済み <b data-k="priced">${st.priced}</b> 種類・未取得 <b data-k="unpriced">${st.unpriced}</b> 種類</span>`;
}

function renderWants() {
  $title.textContent = 'ほしいカード一覧';
  $back.classList.remove('hidden');
  $back.setAttribute('href', wantsFrom === 'zukan' ? '#/zukan' : '#/');
  const all = wantCards(state, fullCatalog);
  if (!all.length) {
    wantsDraw = null;
    $main.innerHTML = `<section class="panel wempty" data-test="wempty">
      <h2 class="whead">${starSvg(true, 24)} ほしいカード一覧</h2>
      <p><b>ほしいカードはまだ登録されていません</b></p>
      <p class="note">コレクションや図鑑のカード一覧で、まだ持っていないカードの画像の右上にある <span class="wmini">${starSvg(false, 14)}</span> をタップすると登録できます（カードの拡大画面の「ほしいカードに登録」からも登録できます）。所持済みのカードにも付けられます（星は自分で外すまでそのまま残ります）。</p>
      <div class="btns"><a class="btn" href="#/">コレクションへ</a><a class="btn" href="#/zukan">図鑑へ</a></div></section>`;
    return;
  }
  const seriesWith = fullCatalog.series.filter((s) => s.cards.some((c) => isWanted(state, c.id))).sort((a, b) => compareSeriesCode(a.code, b.code));
  if (wf.series && !seriesWith.some((s) => s.code === wf.series)) wf.series = '';
  const scopeCards = () => (wf.series ? all.filter((c) => c.series === wf.series) : all);
  const rarities = () => raritiesOf(scopeCards(), fullCatalog.rarityOrder ?? []);
  if (wf.rarity && !rarities().includes(wf.rarity)) wf.rarity = '';
  const tot = wantStats(state, feed, all);
  $main.innerHTML = `
    <section class="panel whead-panel" data-test="whead">
      <h2 class="whead">${starSvg(true, 24)} ほしいカード一覧</h2>
      <div class="wtotal"><span class="wn"><b data-test="wtypes">${fmt(tot.types)}</b> 種類</span>${wantSumHtml(tot).replace('class="wsum"', 'class="wsum" data-test="wsum"').replace('class="wsub"', 'class="wsub" data-test="wsub"')}</div>
      <p class="note">買取相場合計は、ほしいカードを1種類1枚ずつとして、取得済みの<b>買取価格</b>（お店が買い取る価格）を合計した参考値です。購入に必要な金額ではありません。価格未取得のカードは0円にせず、合計に含めていません。コレクションの参考資産額には加えていません。</p>
    </section>
    <details class="panel wseries" data-test="wseries"${seriesWith.length > 1 ? ' open' : ''}><summary>シリーズ別の集計（${seriesWith.length} シリーズ）</summary>
      <div class="wslist">
        <button type="button" class="wsrow${wf.series ? '' : ' on'}" data-ws="" data-test="wsrow-all"><span class="wspkg wsall">${starSvg(true, 22)}</span>
          <span class="wsinfo"><b>全シリーズ</b><span><b data-k="types">${tot.types}</b> 種類・${wantSumHtml(tot)}</span></span></button>
        ${seriesWith.map((s) => { const st = wantStats(state, feed, s.cards); return `<button type="button" class="wsrow${wf.series === s.code ? ' on' : ''}" data-ws="${esc(s.code)}" data-test="wsrow">
          <span class="wspkg">${s.package ? `<img src="${esc(s.package)}" alt="" loading="lazy">` : `<span class="wscode">${esc(s.code)}</span>`}</span>
          <span class="wsinfo"><b>${esc(s.code)} ${esc(s.name)}</b><span><b data-k="types">${st.types}</b> 種類・${wantSumHtml(st)}</span></span></button>`; }).join('')}
      </div></details>
    <div class="controls">
      <div class="seg" role="group" aria-label="表示するほしいカード" data-test="wown-seg">
        ${[['all', 'すべて'], ['missing', '未所持'], ['owned', '所持済み']].map(([v, l]) => `<button type="button" data-wown="${v}" aria-pressed="${wf.own === v}">${l}</button>`).join('')}
      </div>
      <input id="wq" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="カード名・番号で検索" aria-label="カード名・番号で検索" value="${esc(wf.q)}">
      <div class="row3">
        <select id="wseries" aria-label="シリーズで絞り込み"><option value="">全シリーズ</option>${seriesWith.map((s) => `<option value="${esc(s.code)}"${wf.series === s.code ? ' selected' : ''}>${esc(s.code)} ${esc(s.name)}</option>`).join('')}</select>
        <select id="wrarity" aria-label="レアリティで絞り込み"></select>
        <select id="wsort" aria-label="並べ替え">${WSORTS.map(([v, l]) => `<option value="${v}"${wf.sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </div>
    </div>
    <p class="resultinfo" id="winfo"></p>
    <div class="zgrid" id="wgrid"></div>`;
  const $grid = $main.querySelector('#wgrid');
  const $rar = $main.querySelector('#wrarity');
  const fillRarity = () => {
    const rs = rarities();
    if (wf.rarity && !rs.includes(wf.rarity)) wf.rarity = '';
    $rar.innerHTML = `<option value="">全レアリティ</option>${rs.map((r) => `<option value="${esc(r)}"${wf.rarity === r ? ' selected' : ''}>${esc(rarityLabel(r))}（${scopeCards().filter((c) => c.rarity === r).length}）</option>`).join('')}`;
  };
  const draw = () => {
    const list = sortWants(filterCards(all, state, { q: wf.q, rarity: wf.rarity, series: wf.series, own: wf.own }), state, feed, wf.sort);
    viewerList = list.map((c) => c.id);
    const st = wantStats(state, feed, list);
    $main.querySelector('#winfo').innerHTML = `<span data-test="wshown">${list.length}</span> 種類を表示中（ほしいカード 全 ${all.length} 種類）${list.length !== all.length ? `・表示中の買取相場合計 ${st.priced ? yen(st.sum) : '－'}（未取得 ${st.unpriced} 種類）` : ''}`;
    $grid.innerHTML = list.length ? list.map(wcellHtml).join('') : '<p class="empty">該当するカードはありません</p>';
  };
  fillRarity();
  draw();
  // 星を外した・入手したカードは一覧から外す（集計も作り直す。スクロール位置はそのまま）
  wantsDraw = () => { const y = window.scrollY; renderWants(); window.scrollTo(0, y); };
  $main.querySelector('#wq').addEventListener('input', (e) => { wf.q = e.target.value; draw(); });
  $main.querySelector('#wseries').addEventListener('change', (e) => { wf.series = e.target.value; fillRarity(); draw(); syncSeriesRows(); });
  $rar.addEventListener('change', (e) => { wf.rarity = e.target.value; draw(); });
  $main.querySelectorAll('[data-wown]').forEach((b) => b.addEventListener('click', () => {
    wf.own = b.dataset.wown;
    $main.querySelectorAll('[data-wown]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  $main.querySelector('#wsort').addEventListener('change', (e) => { wf.sort = e.target.value; draw(); });
  const syncSeriesRows = () => $main.querySelectorAll('[data-ws]').forEach((b) => b.classList.toggle('on', b.dataset.ws === wf.series));
  $main.querySelectorAll('[data-ws]').forEach((b) => b.addEventListener('click', () => {
    wf.series = b.dataset.ws;
    $main.querySelector('#wseries').value = wf.series;
    fillRarity();
    draw();
    syncSeriesRows();
    $main.querySelector('.controls').scrollIntoView({ block: 'start' });
  }));
  $grid.addEventListener('click', (e) => {
    const w = e.target.closest('[data-want]');
    if (w) { toggleWant(w.dataset.want); return; }
    const b = e.target.closest('[data-wid]');
    if (b) openViewer(b.dataset.wid, 'wants');
  });
}

// ---------- BOXコレクション（Ver.2.0.0）：シュリンク付き未開封BOXの所持箱数・参考資産額 ----------

/** BOXの商品データ（data/boxes.json）。読めなければ null（カードの機能はそのまま使える） */
let boxCatalog = null;
let boxError = '';
/** BOX一覧の条件（画面を離れても保持） */
const bf = { own: 'all', era: '', q: '', sort: 'new' };
const BSORTS = [['new', '発売日が新しい順'], ['old', '発売日が古い順'], ['high', '買取相場が高い順'], ['low', '買取相場が安い順'], ['count', '所持箱数が多い順'], ['value', '評価額が高い順']];
let boxDraw = null;
/** 端末の BOX 管理データ（所持箱数・手動の買取価格・今回の登録・BOX登録履歴） */
const B = () => state.boxes ?? emptyBoxes();
function setBoxes(sub) {
  state = { ...state, boxes: { counts: sub.counts ?? {}, prices: sub.prices ?? {}, session: sub.session ?? null, history: sub.history ?? [] } };
}
const eraName = (code) => boxCatalog?.series.find((s) => s.code === code)?.name ?? code;
/** BOX の価格は端末で記録した買取価格だけ（自動取得の取得元がないため。Ver.2.0.0） */
const boxPrice = (id) => priceInfo(B(), null, id);

async function loadBoxes() {
  try {
    const r = await fetch('data/boxes.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(`BOXデータを読み込めませんでした（${r.status}）`);
    boxCatalog = prepareBoxes(await r.json());
  } catch (e) {
    boxError = e.message || 'BOXデータを読み込めませんでした';
  }
}

/** BOX外箱の写真（横4：縦3の枠に、縦横比を保って全体を収める）。写真がなければ「画像未取得」 */
/**
 * BOX写真のアドレスに、画像を取り込んだ日時を付ける（Ver.2.0.3）。
 * 画像集を取り込み直したとき、iPhone（WebKit）が同じアドレスの古い画像をメモリから表示し続けないようにするため。
 * Service Worker は付加部分を無視して端末内の画像を返す（オフラインでも表示できる）
 */
const boxImgSrc = (b) => (packInfo?.importedAt ? `${b.image}?v=${encodeURIComponent(packInfo.importedAt)}` : b.image);

function boxImgHtml(b, big = false) {
  const mine = userPhotos.get(b.id);
  if (mine) return `<img src="${mine}" alt="${esc(b.name)} BOX（自分で登録した写真）" decoding="async" data-mine="1"${big ? '' : ' loading="lazy"'}>`;
  return b.image
    ? `<img src="${esc(boxImgSrc(b))}" alt="${esc(b.name)} BOX" decoding="async" data-bfallback="1"${big ? '' : ' loading="lazy"'}>`
    : `<span class="bnoimg" data-test="bnoimg"><b>画像未取得</b><small>${esc(b.name)}</small></span>`;
}

function boxQtyHtml(b, cls = 'qty') {
  const n = countOf(B(), b.id);
  return `<div class="${cls}${n ? ' on' : ''}" role="group" aria-label="${esc(b.name)} の所持箱数">
    <button type="button" class="qbtn" data-bact="dec" aria-label="${esc(b.name)} を1箱減らす"${n === 0 ? ' disabled' : ''}>－</button>
    <button type="button" class="qnum" data-bact="edit" aria-label="所持箱数 ${n}箱（タップで数字を入力）"><b>${n}</b>箱</button>
    <button type="button" class="qbtn" data-bact="inc" aria-label="${esc(b.name)} を1箱増やす"${n >= MAX_COUNT ? ' disabled' : ''}>＋</button>
  </div>`;
}

function boxPriceHtml(b) {
  const pi = boxPrice(b.id);
  return `<div class="pr${pi ? '' : ' nop'}" data-test="bprice"><span class="pl">買取相場（1箱）</span>
    <b class="pv">${pi ? yen(pi.p) : '相場未取得'}</b>${pi ? changeHtml(pi) : ''}</div>`;
}

function boxEvalHtml(b) {
  const pi = boxPrice(b.id);
  return `<div class="ev" data-test="beval">評価額 <b>${pi ? yen(countOf(B(), b.id) * pi.p) : '－'}</b></div>`;
}

function boxDeltaHtml(b) {
  const d = sessionDelta(B(), b.id);
  return `<div class="sdelta${d > 0 ? ' plus' : d < 0 ? ' minus' : ''}" data-test="bdelta">${d ? `今回 ${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}箱` : ''}</div>`;
}

/** BOX一覧の1商品：写真 → 買取相場 → 価格変動 → 商品コード・シリーズ → 商品名 → 所持箱数 → 評価額 */
function boxCellHtml(b) {
  return `<div class="cell bcell" data-bid="${esc(b.id)}">
    <button type="button" class="zoom" data-bact="zoom" aria-label="${esc(b.name)} の詳細を開く"><div class="bimg">${boxImgHtml(b)}</div></button>
    ${boxPriceHtml(b)}
    <div class="meta"><span>${esc(b.code ?? '商品コード不明')}・${esc(eraName(b.era))}</span></div>
    <div class="bname" title="${esc(b.name)}">${esc(b.name)}</div>
    ${boxQtyHtml(b)}
    ${boxDeltaHtml(b)}
    ${boxEvalHtml(b)}
  </div>`;
}

function updateBoxCell(id) {
  const el = $main.querySelector(`.bcell[data-bid="${CSS.escape(id)}"]`);
  const b = boxCatalog?.byId.get(id);
  if (!el || !b) return;
  el.querySelector('.qty').outerHTML = boxQtyHtml(b);
  el.querySelector('.sdelta').outerHTML = boxDeltaHtml(b);
  el.querySelector('.pr').outerHTML = boxPriceHtml(b);
  el.querySelector('.ev').outerHTML = boxEvalHtml(b);
}

/** 上部の3項目（数字だけ。ボタンにはしない） */
function boxSummaryHtml() {
  const st = boxStats(B(), null, boxCatalog.boxes);
  return `<section class="panel bsum" data-test="bsum" aria-label="BOXの集計">
    <div class="bstats">
      <div><b data-test="b-types">${fmt(st.owned)}</b><span>所持BOX種類数</span></div>
      <div><b data-test="b-copies">${fmt(st.copies)}</b><span>総所持BOX数</span></div>
      <div><b data-test="b-value">${st.pricedTypes ? yen(st.value) : '－'}</b><span>BOX参考資産額</span></div>
    </div>
    <p class="note" data-test="b-valuenote">評価額を計算できたBOX <b>${st.pricedTypes}</b> 種類・${fmt(st.pricedCopies)} 箱／買取相場未取得の所持BOX <b>${st.unpricedTypes}</b> 種類・${fmt(st.unpricedCopies)} 箱${st.partial ? '（未取得のBOXは0円にせず、参考資産額に含めていません）' : ''}</p>
  </section>`;
}

/** カード・BOXの総参考資産額（コンパクトな1枠） */
function totalAssetsHtml() {
  const card = valueStats(state, feed, allCards(catalog));
  const box = boxCatalog ? boxStats(B(), null, boxCatalog.boxes) : { value: 0, pricedTypes: 0, partial: false };
  const psa = psaCatalog ? psaStats(P(), psaFeed, psaCatalog.cards) : null;
  const t = totalAssets(card, box, psa);
  const v = (ok, n) => (ok ? yen(n) : '－');
  return `<section class="panel tassets" data-test="tassets" aria-label="カード・BOXの総参考資産額">
    <div class="tarow"><span>カード参考資産額</span><b data-test="ta-card">${v(card.ownedPriced > 0, t.card)}</b></div>
    <div class="tarow"><span>BOX参考資産額</span><b data-test="ta-box">${v(box.pricedTypes > 0, t.box)}</b></div>
    ${psa ? `<div class="tarow"><span>PSA10参考資産額</span><b data-test="ta-psa">${v(psa.pricedTypes > 0, t.psa)}</b></div>` : ''}
    <div class="tarow total"><span>${psa ? 'カード・PSA10・BOX総参考資産額' : 'カード・BOX総参考資産額'}</span><b data-test="ta-total">${v(t.any, t.total)}</b></div>
    ${t.partial ? `<p class="note" data-test="ta-partial">買取相場を取得できたカード・${psa ? 'PSA10・' : ''}BOXだけの合計です（価格未取得のものは含みません）。</p>` : ''}
  </section>`;
}

function boxSessionBarHtml() {
  const st = sessionStats(B());
  if (!st.changedTypes) return '';
  return `<section class="sbar" data-test="bsbar" aria-label="BOXの今回の登録">
    <div class="sbt">BOXの今回の登録<small>${esc(dtShort(st.startedAt))} から</small></div>
    <div class="sbn"><span>追加 <b data-k="types">${fmt(st.addedTypes)}</b> 種類</span><span class="plus">＋<b data-k="added">${fmt(st.added)}</b> 箱</span>${st.removed ? `<span class="minus">減少 <b data-k="removed">${fmt(st.removed)}</b> 箱</span>` : ''}</div>
    <div class="sbbtns"><a class="btn" href="#/boxes/history">BOX登録履歴</a><button type="button" class="btn" data-bsb="end" data-test="bsb-end">今回の登録を終了する</button></div>
  </section>`;
}

function updateBoxHead() {
  const s = $main.querySelector('[data-test=bsum]');
  if (s) s.outerHTML = boxSummaryHtml();
  const t = $main.querySelector('[data-test=tassets]');
  if (t) t.outerHTML = totalAssetsHtml();
  const w = $main.querySelector('#bsbarwrap');
  if (w) w.innerHTML = boxSessionBarHtml();
}

function renderBoxes() {
  $title.textContent = 'BOXコレクション';
  $back.classList.add('hidden');
  if (!boxCatalog) {
    boxDraw = null;
    $main.innerHTML = `<section class="panel"><h2>BOXデータを読み込めません</h2><p class="warn">${esc(boxError)}</p><p class="note">カードのデータ・所持箱数は変更していません。</p></section>`;
    return;
  }
  $main.innerHTML = `
    ${boxSummaryHtml()}
    ${totalAssetsHtml()}
    <div id="bsbarwrap">${boxSessionBarHtml()}</div>
    <div class="controls">
      <div class="seg" role="group" aria-label="表示するBOX">
        ${[['all', 'すべて'], ['owned', '所持済み'], ['missing', '未所持']].map(([v, l]) => `<button type="button" data-bown="${v}" aria-pressed="${bf.own === v}">${l}</button>`).join('')}
      </div>
      <div class="row2">
        <select id="bera" aria-label="シリーズ・世代で絞り込み"><option value="">全シリーズ</option>${boxCatalog.series.map((s) => `<option value="${esc(s.code)}"${bf.era === s.code ? ' selected' : ''}>${esc(s.name)}（${s.cards.length}）</option>`).join('')}</select>
        <select id="bsort" aria-label="並べ替え">${BSORTS.map(([v, l]) => `<option value="${v}"${bf.sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <input id="bq" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="商品名・商品コードで検索" aria-label="商品名・商品コードで検索" value="${esc(bf.q)}">
    </div>
    <p class="resultinfo" id="binfo"></p>
    <div class="bgrid" id="bgrid"></div>
    <p class="note histlink"><a href="#/boxes/history" data-test="bhistlink">BOX登録履歴 ›</a></p>
    <p class="note">BOXコレクションは、シュリンク付き未開封BOXの所持箱数を管理します。商品情報は${esc(boxCatalog.source)}（${esc(boxCatalog.dataVersion)} 確認）。定価・商品コードは公式に確認できたものだけ、写真は商品名と外箱を照合できたものだけ表示しています。</p>`;
  const $grid = $main.querySelector('#bgrid');
  const draw = () => {
    const list = sortBoxes(filterBoxes(boxCatalog.boxes, B(), bf), B(), null, bf.sort);
    viewerList = list.map((b) => b.id);
    $main.querySelector('#binfo').textContent = `${list.length} 商品を表示中（全 ${boxCatalog.boxes.length} 商品）`;
    $grid.innerHTML = list.length ? list.map(boxCellHtml).join('') : '<p class="empty">該当するBOXはありません</p>';
  };
  draw();
  boxDraw = draw;
  $main.querySelectorAll('[data-bown]').forEach((b) => b.addEventListener('click', () => {
    bf.own = b.dataset.bown;
    $main.querySelectorAll('[data-bown]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  $main.querySelector('#bera').addEventListener('change', (e) => { bf.era = e.target.value; draw(); });
  $main.querySelector('#bsort').addEventListener('change', (e) => { bf.sort = e.target.value; draw(); });
  $main.querySelector('#bq').addEventListener('input', (e) => { bf.q = e.target.value; draw(); });
  $grid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-bact]');
    if (!btn) return;
    const id = btn.closest('.bcell').dataset.bid;
    if (btn.dataset.bact === 'zoom') openViewer(id, 'box');
    else boxCountAction(id, btn.dataset.bact);
  });
}
// BOXの今回の登録バーは作り直されるので、終了ボタンは $main で受ける
$main.addEventListener('click', (e) => { if (e.target.closest('[data-bsb=end]')) { e.preventDefault(); endBoxFlow(); } });

/** BOXの所持箱数：－・＋・数字の入力（0〜9999 の整数だけ） */
async function boxCountAction(id, act) {
  const n = countOf(B(), id);
  if (act === 'inc') applyBoxCount(id, Math.min(MAX_COUNT, n + 1));
  else if (act === 'dec') applyBoxCount(id, Math.max(0, n - 1));
  else if (act === 'edit') {
    const b = boxCatalog.byId.get(id);
    const v = await countDialog(b, { unit: '箱', current: n });
    if (v !== null) applyBoxCount(id, v);
  }
}

function applyBoxCount(id, n) {
  if (n === countOf(B(), id)) return;
  try {
    const cur = B();
    setBoxes(withSession(cur, setCount(cur, id, n))); // BOXの今回の登録（カードの登録とは別）
  } catch (err) {
    toast(err.message, true);
    return;
  }
  updateBoxCell(id);
  updateBoxHead();
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  persist();
}

/** BOXの今回の登録を終了：BOX登録履歴に保存（所持箱数は変えない） */
async function endBoxFlow() {
  const st = sessionStats(B());
  const items = sessionItems(B(), boxCatalog);
  const ok = await confirmDialog({
    title: 'BOXの今回の登録を終了しますか？',
    body: items.length
      ? `<p data-test="bend-sum">追加 <b>${fmt(st.addedTypes)}</b> 種類・<b class="plus">＋${fmt(st.added)}</b> 箱${st.removed ? `・減少 <b class="minus">${fmt(st.removed)}</b> 箱` : ''}</p><p class="note">この内容を「BOX登録履歴」に保存します（カードの登録履歴とは別）。所持箱数は変わりません。</p>`
      : '<p>今回の登録で変わったBOXはありません。履歴は作らずに終了します。</p>',
    ok: '終了する',
  });
  if (!ok) return;
  const r = endSession(B(), boxCatalog);
  setBoxes(r.state);
  await persist();
  toast(r.entry ? 'BOXの今回の登録を終了し、BOX登録履歴に保存しました' : 'BOXの今回の登録を終了しました');
  route();
}

/** BOX登録履歴（アプリ内で所持箱数を変えた記録。購入日の記録ではない） */
function renderBoxHistory() {
  $title.textContent = 'BOX登録履歴';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/boxes');
  const hist = B().history ?? [];
  const live = sessionItems(B(), boxCatalog ?? { series: [], byId: new Map() });
  $main.innerHTML = `<section class="panel"><p class="note">BOXの「今回の登録を終了する」で保存した記録です（新しい順）。アプリ内で所持箱数を変えた記録で、購入日の記録ではありません。カードの登録履歴とは別に管理しています。</p></section>
    ${live.length ? `<section class="panel" data-test="blive"><h2>登録途中（まだ終了していない登録）</h2>${boxItemsTable(live)}<div class="btns"><button type="button" class="btn" data-bsb="end">今回の登録を終了する</button></div></section>` : ''}
    ${hist.length ? `<div class="hlist" data-test="bhlist">${hist.map((h) => `<a class="hitem" href="#/boxes/history/${esc(h.id)}" data-test="bhitem">
        <div class="hdate">${esc(dtFull(h.startedAt))} 〜 ${esc(dtShort(h.endedAt))}</div>
        <div class="hsum">追加 <b>${h.addedTypes}</b> 種類・<span class="plus">＋${h.added} 箱</span>${h.removed ? ` <span class="minus">減少 ${h.removed} 箱</span>` : ''}</div>
        <div class="hser">${h.items.slice(0, 3).map((x) => esc(x.name)).join('・')}${h.items.length > 3 ? ` ほか${h.items.length - 3}商品` : ''}</div></a>`).join('')}</div>`
      : '<section class="panel"><p data-test="bhempty">まだBOX登録履歴はありません。所持箱数を変えたあと「今回の登録を終了する」を押すと、ここに記録されます。</p></section>'}`;
}

function boxItemsTable(items) {
  return `<table class="htable btable"><thead><tr><th>商品名</th><th>前</th><th>後</th><th>増減</th></tr></thead><tbody>
    ${items.map((x) => `<tr data-id="${esc(x.id)}"><td>${esc(x.name || x.id)}</td><td>${x.before}</td><td>${x.after}</td><td class="${x.diff > 0 ? 'plus' : 'minus'}">${x.diff > 0 ? '＋' : '－'}${Math.abs(x.diff)}</td></tr>`).join('')}
  </tbody></table>`;
}

function renderBoxHistoryDetail(id) {
  const h = (B().history ?? []).find((x) => x.id === id);
  $title.textContent = 'BOX登録の内容';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/boxes/history');
  if (!h) { $main.innerHTML = '<section class="panel"><p>この登録履歴は見つかりません。</p><p><a href="#/boxes/history">BOX登録履歴へ ›</a></p></section>'; return; }
  $main.innerHTML = `<section class="panel" data-test="bhdetail">
      <dl class="hmeta"><dt>登録日時</dt><dd>${esc(dtFull(h.startedAt))} 〜 ${esc(dtFull(h.endedAt))}</dd>
      <dt>追加</dt><dd><b>${h.addedTypes}</b> 種類・<span class="plus">＋${h.added} 箱</span></dd>${h.removed ? `<dt>減少</dt><dd class="minus">${h.removed} 箱</dd>` : ''}</dl>
      ${boxItemsTable(h.items)}
    </section>`;
}

/** BOXの詳細（拡大）画面：カードの拡大画面と同じ仕組み（左右・下スワイプ、前／次、閉じる、セーフエリア） */
function drawBoxViewer(id, full = false) {
  viewerFull = full;
  const b = boxCatalog.byId.get(id);
  const pi = boxPrice(id);
  const n = countOf(B(), id);
  const d = sessionDelta(B(), id);
  const ar = b.image && b.imageSize ? b.imageSize.w / b.imageSize.h : 4 / 3;
  const hist = priceHistory(B(), null, id);
  const mine = B().prices?.[id] ?? [];
  $viewer.innerHTML = `<div class="vbody vbox">
    <div class="vimgwrap bvimg" style="--ar:${ar.toFixed(5)};--vreserve:${232 + (d ? 46 : 0)}px">${boxImgHtml(b, true)}</div>
    <div class="vinfo">
      <div class="t"><b data-test="bv-name">${esc(b.name)}</b><span>${esc(eraName(b.era))}・${esc(b.code ?? '商品コード不明')}</span></div>
      ${boxQtyHtml(b, 'qty vqty')}
    </div>
    ${d ? `<div class="vsession" data-test="bvsession"><span>登録前 <b>${fmt(n - d)}</b>箱</span><span class="${d > 0 ? 'plus' : 'minus'}">今回 <b>${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}</b>箱</span><span>現在 <b>${fmt(n)}</b>箱</span></div>` : ''}
    <button type="button" class="btn vclosebar" data-v="close" data-test="vclose-top">× 閉じる</button>
    <section class="vprice bvphoto" data-test="bvphoto">
      <p class="note">${userPhotos.has(id) ? '<b data-test="bv-mine">自分で登録した写真を表示中</b>（この端末の中だけに保存）' : b.image ? `取り込んだBOX写真を表示中（出典：${esc(b.imageSource ?? 'BOX画像集')}）` : 'このBOXの外箱写真は未取得です。自分で撮った写真を登録できます（この端末の中だけに保存し、送信しません）。'}</p>
      <div class="btns">
        <label class="btn" for="bphotofile" data-test="bv-photo">${userPhotos.has(id) ? '写真を変更' : '自分の写真を登録'}</label>
        <input type="file" id="bphotofile" accept="image/*" class="sr">
        ${userPhotos.has(id) ? `<button type="button" class="btn danger" data-v="bphotodel" data-test="bv-photodel">${b.image ? '元の写真に戻す' : '写真を削除'}</button>` : ''}
      </div>
    </section>
    <section class="vprice bvinfo" data-test="bvinfo">
      <dl class="hmeta">
        <dt>発売日</dt><dd data-test="bv-date">${b.releaseDate ? esc(dateJa(b.releaseDate)) : '不明'}</dd>
        <dt>商品分類</dt><dd>${esc(b.kind)}</dd>
        <dt>発売時の定価</dt><dd data-test="bv-price">${b.boxPrice ? `${yen(b.boxPrice)}（税込・1BOX）<br><small>${esc(b.boxPriceNote ?? '')}</small>` : `不明${b.packPrice ? `<br><small>参考：パック ${esc(b.packPrice)}</small>` : ''}`}</dd>
        <dt>商品情報</dt><dd><a href="${esc(b.sourceUrl)}" target="_blank" rel="noopener noreferrer">公式サイト</a></dd>
      </dl>
    </section>
    <section class="vprice" data-test="vprice">
      <div class="vp1"><span class="pl">買取相場（シュリンク付き未開封・1箱）</span><b class="pv" data-test="vprice-value">${pi ? yen(pi.p) : '相場未取得'}</b>${pi ? changeHtml(pi, true) : ''}</div>
      ${pi ? `<p class="note" data-test="vprice-src">取得元：${esc(pi.src)}・${esc(dt(pi.at))} に確認（自分で記録した価格）${pi.prev ? `<br>前回（同じ取得元）：${yen(pi.prev.p)}・${esc(dt(pi.prev.at))}` : ''}</p>` : '<p class="note">このBOXの買取価格はまだ記録されていません（0円とは別です）。</p>'}
      <p class="vev" data-test="vprice-eval">評価額（${n}箱 × 買取相場）<b>${pi ? yen(n * pi.p) : '－'}</b></p>
      <div class="seg vperiod" role="group" aria-label="グラフの期間">${PERIODS.map(([p, l]) => `<button type="button" data-v="period" data-p="${p}" aria-pressed="${chartPeriod === p}">${l}</button>`).join('')}</div>
      ${chartHtml(hist, chartPeriod)}
      ${hist.length ? `<details class="vhist"><summary>価格の記録（${hist.length}件）</summary><ul>${[...hist].reverse().map((r) => `<li><span>${esc(dt(r.at))}</span><span>${esc(r.src)}</span><b>${yen(r.p)}</b>${mine.some((m) => m.at === r.at && m.src === r.src) ? `<button type="button" class="btn small" data-v="delprice" data-at="${esc(r.at)}" data-src="${esc(r.src)}" aria-label="この記録を削除">削除</button>` : ''}</li>`).join('')}</ul></details>` : ''}
      <button type="button" class="btn" data-v="addprice">買取価格を記録する</button>
    </section>
    <div class="vnav">
      <button type="button" class="btn" data-v="prev" ${viewerIndex <= 0 ? 'disabled' : ''}>‹ 前</button>
      <button type="button" class="btn" data-v="next" ${viewerIndex < 0 || viewerIndex >= viewerList.length - 1 ? 'disabled' : ''}>次 ›</button>
    </div>
  </div>`;
  $viewer.dataset.id = id;
}

/** 保存・設定：BOXの画像・手動価格・登録履歴 */
function boxSettingsHtml() {
  if (!boxCatalog) return '';
  const total = boxCatalog.boxes.filter((b) => boxRawImages.has(b.id)).length;
  const shown = boxCatalog.boxes.filter((b) => b.image).length;
  const prices = Object.values(B().prices ?? {}).reduce((n, l) => n + l.length, 0);
  return `<section class="panel" data-test="bsettings">
      <h2>BOXコレクション</h2>
      <ul class="pkstat">
        <li data-k="bimg">BOX写真<b data-test="bimgcount">${shown} / ${boxCatalog.boxes.length} 商品</b></li>
        <li>保存容量<b data-bsize>${imageMode === 'import' ? '…' : '－'}</b></li>
        <li>自分で登録したBOX写真<b data-test="bmine">${userPhotos.size} 商品・<span data-bminesize>…</span></b></li>
        <li>手動で記録したBOXの買取価格<b data-test="bprices">${prices} 件</b></li>
        <li>BOX登録履歴<b>${(B().history ?? []).length} 件</b></li>
      </ul>
      <p class="note">BOX写真は画像パック「<b>ポケモンカードBOX画像集.pccpack</b>」を上の「画像をまとめて取り込む」で取り込むと表示します（写真のあるBOX：${total} 商品。公式サイトと通販サイトの商品ページで、商品名・JANコード・外箱を照合した写真だけを収録）。写真がないBOXも、商品情報と所持箱数の管理は使えます。</p>
      <p class="note">BOXの買取相場は、条件に合う無料の取得元が見つかっていないため自動更新していません。BOXの詳細画面の「買取価格を記録する」で、お店で確認したシュリンク付き未開封BOXの買取価格を記録できます。</p>
      <p class="note">自分で登録したBOX写真は、この端末の中だけに保存し、外部には送信しません。<b>バックアップ（JSON）には含まれません</b>（端末を変えるときは、もう一度登録してください）。復元しても、この端末の写真は消えません。</p>
      <div class="btns"><a class="btn" href="#/boxes/history">BOX登録履歴を見る</a>${imageMode === 'import' && shown ? '<button type="button" class="btn danger" id="bimgdel">BOX写真を削除</button>' : ''}${userPhotos.size ? '<button type="button" class="btn danger" id="bminedel">自分で登録した写真をすべて削除</button>' : ''}</div>
    </section>`;
}

async function fillBoxSize() {
  const cell = $main.querySelector('[data-bsize]');
  if (!cell || imageMode !== 'import' || !('caches' in window)) return;
  try {
    const cache = await caches.open(IMAGE_CACHE);
    let bytes = 0;
    for (const p of boxRawImages.values()) { const r = await cache.match(new URL(p, location.href).href); if (r) bytes += Number(r.headers.get('Content-Length')) || 0; }
    cell.textContent = `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  } catch {}
}

/** BOX写真だけを削除する（カード画像・パック写真は消さない） */
async function deleteBoxImages() {
  const ok = await confirmDialog({ title: 'BOX写真を削除しますか？', body: '<p>この端末に保存したBOX外箱の写真を削除します。カード画像・パック写真・所持箱数は消えません。</p>', ok: '削除する', danger: true });
  if (!ok) return;
  const cache = await caches.open(IMAGE_CACHE);
  for (const p of boxRawImages.values()) await cache.delete(new URL(p, location.href).href);
  forgetDriveSync('box');
  toast('BOX写真を削除しました');
  setTimeout(() => location.reload(), 500);
}

// ---------- 自分で登録するBOX写真（Ver.2.0.1） ----------
// 写真はこの端末の Cache Storage（pcc-user-photos）だけに保存し、外部へは送信しない。
// 公式の画像（pcc-images）とは保存場所を分ける：「取り込んだ画像を削除」「BOX写真を削除」では消えない。
// 大きい写真は長辺 1200px の JPEG に縮小して保存する（縦横比はそのまま。切り取り・引き伸ばしはしない）
const USER_PHOTO_CACHE = 'pcc-user-photos';
const userPhotoKey = (id) => new URL(`user-photos/${id}.jpg`, location.href).href;
/** 商品ID → 表示用の URL（blob:） */
const userPhotos = new Map();

async function loadUserPhotos() {
  if (!('caches' in window) || !boxCatalog) return;
  try {
    if (!(await caches.has(USER_PHOTO_CACHE))) return; // ないときに空のキャッシュを作らない
    const c = await caches.open(USER_PHOTO_CACHE);
    for (const req of await c.keys()) {
      const id = decodeURIComponent(req.url.split('/').pop().replace(/\.jpg$/, ''));
      if (!boxCatalog.byId.has(id)) continue;
      const r = await c.match(req);
      if (r) userPhotos.set(id, URL.createObjectURL(await r.blob()));
    }
  } catch {}
}

/** 写真を読み込んで縮小する（長辺 1200px まで。小さい写真はそのまま） */
async function shrinkPhoto(file) {
  if (!/^image\//.test(file.type || 'image/')) throw new Error('画像ファイルを選んでください。');
  if (file.size > 40 * 1024 * 1024) throw new Error('写真が大きすぎます（40MBまで）。');
  let bmp;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    bmp = await new Promise((ok, ng) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => ng(new Error('この写真は読み込めません（JPEG・PNG などを選んでください）。')); im.src = URL.createObjectURL(file); });
  }
  const w0 = bmp.width, h0 = bmp.height;
  if (!w0 || !h0) throw new Error('この写真は読み込めません。');
  const k = Math.min(1, 1200 / Math.max(w0, h0));
  const cv = document.createElement('canvas');
  cv.width = Math.round(w0 * k);
  cv.height = Math.round(h0 * k);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cv.width, cv.height);
  g.drawImage(bmp, 0, 0, cv.width, cv.height);
  return new Promise((ok, ng) => cv.toBlob((b) => (b ? ok(b) : ng(new Error('写真を保存できませんでした。'))), 'image/jpeg', 0.85));
}

document.addEventListener('change', async (e) => {
  if (e.target.id !== 'bphotofile') return;
  const file = e.target.files?.[0];
  e.target.value = '';
  const id = $viewer.dataset.id;
  if (!file || !id || !boxCatalog?.byId.has(id)) return;
  try {
    const blob = await shrinkPhoto(file);
    const c = await caches.open(USER_PHOTO_CACHE);
    await c.put(userPhotoKey(id), new Response(blob, { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(blob.size) } }));
    if (userPhotos.has(id)) URL.revokeObjectURL(userPhotos.get(id));
    userPhotos.set(id, URL.createObjectURL(blob));
  } catch (err) {
    toast(err?.name === 'QuotaExceededError' ? '端末の空き容量が足りません' : (err?.message || '写真を保存できませんでした'), true);
    return;
  }
  toast('写真を登録しました（この端末の中だけに保存）');
  afterUserPhoto(id);
});

function afterUserPhoto(id) {
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  const cell = $main.querySelector(`.bcell[data-bid="${CSS.escape(id)}"] .bimg`);
  if (cell) cell.innerHTML = boxImgHtml(boxCatalog.byId.get(id));
}

async function deleteUserPhoto(id) {
  const b = boxCatalog.byId.get(id);
  const ok = await confirmDialog({ title: b.image ? '元の写真に戻しますか？' : '写真を削除しますか？', body: `<p>${esc(b.name)} の、自分で登録した写真をこの端末から削除します。${b.image ? '取り込んだBOX写真の表示に戻ります。' : '「画像未取得」の表示に戻ります。'}所持箱数などは変わりません。</p>`, ok: b.image ? '元の写真に戻す' : '削除する', danger: true });
  if (!ok) return;
  try { await (await caches.open(USER_PHOTO_CACHE)).delete(userPhotoKey(id)); } catch {}
  if (userPhotos.has(id)) URL.revokeObjectURL(userPhotos.get(id));
  userPhotos.delete(id);
  toast(b.image ? '元の写真に戻しました' : '写真を削除しました');
  afterUserPhoto(id);
}

async function deleteAllUserPhotos() {
  const ok = await confirmDialog({ title: '自分で登録したBOX写真をすべて削除しますか？', body: `<p>この端末に保存した ${userPhotos.size} 商品分の写真を削除します。公式の画像・カード画像・所持箱数は消えません。</p>`, ok: '削除する', danger: true });
  if (!ok) return;
  try { await caches.delete(USER_PHOTO_CACHE); } catch {}
  for (const u of userPhotos.values()) URL.revokeObjectURL(u);
  userPhotos.clear();
  toast('自分で登録したBOX写真を削除しました');
  renderSettings();
}

async function fillUserPhotoSize() {
  const el = $main.querySelector('[data-bminesize]');
  if (!el) return;
  let bytes = 0;
  try {
    if (await caches.has(USER_PHOTO_CACHE)) {
      const c = await caches.open(USER_PHOTO_CACHE);
      for (const req of await c.keys()) { const r = await c.match(req); if (r) bytes += Number(r.headers.get('Content-Length')) || 0; }
    }
  } catch {}
  el.textContent = `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// ---------- PSA10コレクション（Ver.2.1.0） ----------
// 通常カードとは別の管理（所持枚数・ほしいカード・手動の買取価格・登録履歴は state.psa10）。
// 価格はタシカネの PSA10 買取価格（1店舗の価格。市場平均ではない）。暗号化した data/psa10-prices.enc を、通常カードと同じ合言葉で復号する

let psaCatalog = null;
let psaError = '';
let psaFeed = null;
let psaFeedStatus = { state: 'idle', msg: '', checkedAt: null };
const PSA_ENC_URL = 'data/psa10-prices.enc';
/** PSA10 一覧の条件（画面を離れても保持） */
const pf = { own: 'all', era: '', rarity: '', kind: '', band: '', q: '', sort: 'series' };
const PSORTS = [['series', 'シリーズ順'], ['high', '買取価格が高い順'], ['low', '買取価格が安い順'], ['up', '値上がり額が大きい順'], ['down', '値下がり額が大きい順'], ['change', '変動率が大きい順'], ['count', '所持枚数が多い順'], ['value', '評価額が高い順']];
const PKINDS = [['rare', '高レア'], ['promo', 'プロモ'], ['old', '旧シリーズ'], ['variant', '加工違い'], ['special', '記念・特別商品'], ['error', 'エラー']];
const PSA_PAGE = 90; // 一度に表示する枚数（約3,700件を一度に描かない）
let psaShown = PSA_PAGE;
let psaDraw = null;
let psaRawImages = new Map();
let psaRefImages = new Map(); // 通常版参考画像の置き場所（承認④）
const P = () => state.psa10 ?? emptyPsa();
function setPsa(sub) {
  state = { ...state, psa10: { counts: sub.counts ?? {}, prices: sub.prices ?? {}, wants: sub.wants ?? {}, session: sub.session ?? null, history: sub.history ?? [] } };
}
const psaEraName = (code) => psaCatalog?.series.find((s) => s.code === code)?.name ?? code;
const psaPrice = (id) => priceInfo(P(), psaFeed, id);
const isPsaFeedRec = (r) => !!psaFeed && r?.src === psaFeed.source;

async function loadPsa() {
  try {
    const r = await fetch('data/psa10.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(`PSA10データを読み込めませんでした（${r.status}）`);
    psaCatalog = preparePsa(await r.json());
  } catch (e) {
    psaError = e.message || 'PSA10データを読み込めませんでした';
  }
}

/**
 * 最後に取得した価格から、まだ価格が変わっていないカードの「今回の確認」を足す（取得元は変わったときだけ記録するため）。
 * 足すのは取得元の今回の一覧に載っていたカードだけ（載っていないカードの価格は作らない）
 */
function expandPsaFeed(f) {
  if (!f?.current) return f;
  const cur = new Set(f.current);
  const cards = {};
  for (const [id, list] of Object.entries(f.cards)) {
    const last = list[list.length - 1];
    cards[id] = cur.has(id) && last && Date.parse(last.at) < Date.parse(f.fetchedAt) ? [...list, { ...last, at: f.fetchedAt, seen: true }] : list;
  }
  return { ...f, cards };
}

function parsePsaFeedFull(raw) {
  const f = parsePsaFeed(raw, psaCatalog);
  f.current = Array.isArray(raw.current) ? raw.current.filter((id) => psaCatalog.byId.has(id)) : null;
  return expandPsaFeed(f);
}

/** PSA10 の価格データを取りに行く（失敗しても前回の価格は消さない。古いデータは使わない） */
async function refreshPsaFeed(manual = false) {
  if (!psaCatalog || psaFeedStatus.state === 'loading') return;
  psaFeedStatus = { state: 'loading', msg: '確認中…', checkedAt: null };
  drawPsaFeedState();
  let next;
  try {
    if (!navigator.onLine) throw new Error('オフラインのため取得できません');
    const key = await store.loadPriceKey();
    if (!key) next = { state: 'none', msg: '自動更新の合言葉がこの端末に設定されていません', checkedAt: new Date().toISOString() };
    else {
      const r = await fetch(`${PSA_ENC_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.status === 404) next = { state: 'none', msg: 'PSA10の価格データがまだありません', checkedAt: new Date().toISOString() };
      else if (!r.ok) throw new Error(`PSA10の価格データを取得できませんでした（${r.status}）`);
      else {
        const raw = await decryptFeed(await r.json(), key);
        const f = parsePsaFeedFull(raw);
        if (!psaFeed || f.fetchedAt > psaFeed.fetchedAt || (f.fetchedAt === psaFeed.fetchedAt && (f.checkedAt ?? '') > (psaFeed.checkedAt ?? ''))) {
          psaFeed = f;
          await store.savePsaFeed(raw);
          redrawPsa();
        }
        next = { state: 'ok', msg: '', checkedAt: new Date().toISOString() };
      }
    }
  } catch (e) {
    next = { state: 'error', msg: e?.message ?? '取得できませんでした', checkedAt: new Date().toISOString() };
  }
  psaFeedStatus = next;
  drawPsaFeedState();
  if (manual) {
    if (next.state === 'ok') toast(`PSA10の買取価格を確認しました（${psaFeed?.source ?? ''}）`);
    else toast(`${next.msg}（前回の価格はそのまま表示します）`, next.state === 'error');
  }
}

function psaFeedStateHtml() {
  const f = psaFeed;
  const last = f
    ? `<span class="ok" data-test="psa-feedok">✓ ${esc(f.source)}・${esc(dt(f.fetchedAt))} 取得${f.sourceUpdated ? `（取得元の最終更新 ${esc(f.sourceUpdated)}）` : ''}・${fmt(Object.keys(f.cards).length)} 種類</span>${f.disabled ? `<br><span class="warnline" data-test="psa-disabled">自動取得を停止中：${esc(f.disabledReason ?? '')}</span>` : ''}`
    : 'PSA10の買取価格データ：なし';
  const s = psaFeedStatus;
  const st = s.state === 'loading' ? '<br>確認中…' : s.state === 'error' ? `<br><span class="warnline">${esc(s.msg)}。${f ? '前回取得した価格をそのまま表示しています。' : ''}</span>` : s.state === 'none' ? `<br>${esc(s.msg)}` : s.checkedAt ? `<br>${esc(dt(s.checkedAt))} に確認` : '';
  return last + st;
}
function drawPsaFeedState() {
  const el = document.getElementById('psastate');
  if (el) el.innerHTML = psaFeedStateHtml();
  const b = document.getElementById('psafetch');
  if (b) b.disabled = psaFeedStatus.state === 'loading';
}

/** 価格の種類のしるし：最低保証額と同じ価格・強化買取 */
function psaKindHtml(pi) {
  if (!pi || !isPsaFeedRec(pi) || !pi.k) return '';
  return `${pi.k.includes('g') ? '<span class="pk pk-g" data-test="pk-g" title="タシカネの最低保証額と同じ価格（相場ではない可能性があります）">最低保証額</span>' : ''}${pi.k.includes('b') ? '<span class="pk pk-b" data-test="pk-b" title="タシカネの強化買取（期間・数量限定の上乗せ）">強化買取</span>' : ''}`;
}

function psaImgHtml(c, big = false) {
  if (c.image) return `<img src="${esc(c.image)}" alt="${esc(c.name)}" decoding="async" data-pfallback="1"${big ? '' : ' loading="lazy"'}>${c.imageRef ? '<span class="pref" data-test="pref">通常版参考画像</span>' : ''}`;
  return psaFaceHtml(c, big);
}
function psaFaceHtml(c, big = false) {
  return `<span class="face face-${rarityGroup(c.rarity)}${big ? ' big' : ''}" data-test="pnoimg">
    <span class="fnum">${esc(c.numberLabel)}</span><span class="fname">${esc(c.name)}</span>${c.variant ? `<span class="fvar">${esc(c.variant)}</span>` : ''}
    <span class="frar">${esc(c.rarity === 'なし' ? 'レアリティ表記なし' : c.rarity)}</span><span class="fflag">画像未取得</span></span>`;
}

function psaQtyHtml(c, cls = 'qty') {
  const n = countOf(P(), c.id);
  const label = `PSA10 ${c.numberLabel} ${c.name}`;
  return `<div class="${cls}${n ? ' on' : ''}" role="group" aria-label="${esc(label)} の所持枚数">
    <button type="button" class="qbtn" data-pact="dec" aria-label="${esc(label)} を1枚減らす"${n === 0 ? ' disabled' : ''}>－</button>
    <button type="button" class="qnum" data-pact="edit" aria-label="所持枚数 ${n}枚（タップで数字を入力）"><b>${n}</b>枚</button>
    <button type="button" class="qbtn" data-pact="inc" aria-label="${esc(label)} を1枚増やす"${n >= MAX_COUNT ? ' disabled' : ''}>＋</button>
  </div>`;
}
function psaStarHtml(c) {
  const on = isWanted(P(), c.id);
  return `<button type="button" class="wstar${on ? ' on' : ''}" data-pact="want" data-pwant="${esc(c.id)}" aria-pressed="${on}" aria-label="PSA10 ${esc(c.name)} を${on ? 'ほしいカードから外す' : 'ほしいカードに登録'}">${starSvg(on)}</button>`;
}
function psaPriceHtml(c) {
  const pi = psaPrice(c.id);
  return `<div class="pr${pi ? '' : ' nop'}" data-test="pprice"><span class="pl">${pi && !isPsaFeedRec(pi) ? '買取価格（自分で記録）' : 'タシカネ買取'}</span>
    <b class="pv">${pi ? yen(pi.p) : '価格未取得'}</b>${pi ? changeHtml(pi) : ''}${psaKindHtml(pi)}</div>`;
}
function psaEvalHtml(c) {
  const pi = psaPrice(c.id);
  return `<div class="ev" data-test="peval">評価額 <b>${pi ? yen(countOf(P(), c.id) * pi.p) : '－'}</b></div>`;
}
function psaDeltaHtml(c) {
  const d = sessionDelta(P(), c.id);
  return `<div class="sdelta${d > 0 ? ' plus' : d < 0 ? ' minus' : ''}" data-test="pdelta">${d ? `今回 ${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}枚` : ''}</div>`;
}
function psaCellHtml(c) {
  const n = countOf(P(), c.id);
  return `<div class="cell pcell${n ? ' owned' : ''}${isWanted(P(), c.id) ? ' want' : ''}" data-pid="${esc(c.id)}">
    <button type="button" class="zoom" data-pact="zoom" aria-label="PSA10 ${esc(c.numberLabel)} ${esc(c.name)} を拡大表示"><div class="img">${psaImgHtml(c)}</div></button>
    <span class="wslot">${psaStarHtml(c)}</span>
    ${psaPriceHtml(c)}
    <div class="meta"><span>${esc(c.numberLabel)}</span><span class="rar">${esc(c.rarity === 'なし' ? '' : c.rarity)}</span></div>
    <div class="cname" title="${esc(c.title)}">${esc(c.name)}${c.variant ? `<small class="pvar">${esc(c.variant)}</small>` : ''}</div>
    ${psaQtyHtml(c)}
    ${psaDeltaHtml(c)}
    ${psaEvalHtml(c)}
  </div>`;
}
function updatePsaCell(id) {
  const el = $main.querySelector(`.pcell[data-pid="${CSS.escape(id)}"]`);
  const c = psaCatalog?.byId.get(id);
  if (!el || !c) return;
  el.classList.toggle('owned', countOf(P(), id) > 0);
  el.classList.toggle('want', isWanted(P(), id));
  el.querySelector('.wslot').innerHTML = psaStarHtml(c);
  el.querySelector('.qty').outerHTML = psaQtyHtml(c);
  el.querySelector('.sdelta').outerHTML = psaDeltaHtml(c);
  el.querySelector('.pr').outerHTML = psaPriceHtml(c);
  el.querySelector('.ev').outerHTML = psaEvalHtml(c);
}

function psaSummaryHtml() {
  const st = psaStats(P(), psaFeed, psaCatalog.cards);
  return `<section class="panel bsum" data-test="psum" aria-label="PSA10の集計">
    <div class="bstats">
      <div><b data-test="p-types">${fmt(st.owned)}</b><span>所持種類</span></div>
      <div><b data-test="p-copies">${fmt(st.copies)}</b><span>総所持枚数</span></div>
      <div><b data-test="p-value">${st.pricedTypes ? yen(st.value) : '－'}</b><span>PSA10参考資産額</span></div>
    </div>
    <p class="note" data-test="p-valuenote">評価額を計算できた所持カード <b>${st.pricedTypes}</b> 種類／買取価格未取得の所持カード <b>${st.unpricedTypes}</b> 種類・${fmt(st.unpricedCopies)} 枚${st.partial ? '（未取得のカードは0円にせず、参考資産額に含めていません）' : ''}</p>
    <p class="note" data-test="p-source">${psaFeed ? `買取価格：<b>${esc(psaFeed.source)}</b>（1店舗の買取価格。市場平均ではありません）・${esc(dt(psaFeed.fetchedAt))} 取得${psaFeed.sourceUpdated ? `・取得元の最終更新 ${esc(psaFeed.sourceUpdated)}` : ''}・価格あり ${fmt(st.priced)} / ${fmt(st.total)} 種類` : '買取価格：未取得（設定画面の「PSA10の買取価格」で確認できます。自分で確認した価格は拡大画面で記録できます）'}</p>
  </section>`;
}

function psaSessionBarHtml() {
  const st = sessionStats(P());
  if (!st.changedTypes) return '';
  return `<section class="sbar" data-test="psbar" aria-label="PSA10の今回の登録">
    <div class="sbt">PSA10の今回の登録<small>${esc(dtShort(st.startedAt))} から</small></div>
    <div class="sbn"><span>追加 <b data-k="types">${fmt(st.addedTypes)}</b> 種類</span><span class="plus">＋<b data-k="added">${fmt(st.added)}</b> 枚</span>${st.removed ? `<span class="minus">減少 <b data-k="removed">${fmt(st.removed)}</b> 枚</span>` : ''}</div>
    <div class="sbbtns"><a class="btn" href="#/psa10/history">PSA10登録履歴</a><button type="button" class="btn" data-psb="end" data-test="psb-end">今回の登録を終了する</button></div>
  </section>`;
}

function updatePsaHead() {
  const s = $main.querySelector('[data-test=psum]');
  if (s) s.outerHTML = psaSummaryHtml();
  const t = $main.querySelector('[data-test=tassets]');
  if (t) t.outerHTML = totalAssetsHtml();
  const w = $main.querySelector('#psbarwrap');
  if (w) w.innerHTML = psaSessionBarHtml();
}

function redrawPsa() {
  if ($main.querySelector('#pgrid')) { for (const el of $main.querySelectorAll('.pcell[data-pid]')) updatePsaCell(el.dataset.pid); updatePsaHead(); }
  else if ($main.querySelector('[data-test=tassets]')) { const t = $main.querySelector('[data-test=tassets]'); t.outerHTML = totalAssetsHtml(); }
  if ($viewer.open && viewerMode === 'psa') drawViewer($viewer.dataset.id, viewerFull);
  drawPsaFeedState();
}

function renderPsa() {
  $title.textContent = 'PSA10コレクション';
  $back.classList.add('hidden');
  if (!psaCatalog) {
    psaDraw = null;
    $main.innerHTML = `<section class="panel"><h2>PSA10データを読み込めません</h2><p class="warn">${esc(psaError)}</p><p class="note">カード・BOXのデータと所持枚数は変更していません。</p></section>`;
    return;
  }
  const rarities = raritiesOf(psaCatalog.cards, psaCatalog.rarityOrder);
  $main.innerHTML = `
    ${psaSummaryHtml()}
    ${totalAssetsHtml()}
    <div id="psbarwrap">${psaSessionBarHtml()}</div>
    <div class="controls">
      <div class="seg" role="group" aria-label="表示するカード">
        ${[['all', 'すべて'], ['owned', '所持済み'], ['missing', '未所持'], ['wanted', 'ほしい']].map(([v, l]) => `<button type="button" data-pown="${v}" aria-pressed="${pf.own === v}">${v === 'wanted' ? `${starSvg(true, 14)} ` : ''}${l}</button>`).join('')}
      </div>
      <div class="row2">
        <select id="pera" aria-label="シリーズで絞り込み"><option value="">全シリーズ</option>${psaCatalog.series.map((s) => `<option value="${esc(s.code)}"${pf.era === s.code ? ' selected' : ''}>${esc(s.name)}（${s.cards.length}）</option>`).join('')}</select>
        <select id="prar" aria-label="レアリティで絞り込み"><option value="">全レアリティ</option>${rarities.map((r) => `<option value="${esc(r)}"${pf.rarity === r ? ' selected' : ''}>${esc(rarityLabel(r))}</option>`).join('')}</select>
      </div>
      <div class="row2">
        <select id="pband" aria-label="価格帯で絞り込み"><option value="">全価格帯</option>${PSA_BANDS.map(([v, l]) => `<option value="${v}"${pf.band === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <select id="pkind" aria-label="種類で絞り込み"><option value="">全種類</option>${PKINDS.map(([v, l]) => `<option value="${v}"${pf.kind === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <div class="row2">
        <select id="psort" aria-label="並べ替え">${PSORTS.map(([v, l]) => `<option value="${v}"${pf.sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <input id="pq" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" placeholder="名前・番号・商品名" aria-label="名前・番号・商品名で検索" value="${esc(pf.q)}">
      </div>
    </div>
    <p class="resultinfo" id="pinfo"></p>
    <div class="grid" id="pgrid"></div>
    <div class="btns pmore hidden" id="pmorewrap"><button type="button" class="btn" id="pmore" data-test="pmore">さらに表示</button></div>
    <p class="note histlink"><a href="#/psa10/history" data-test="phistlink">PSA10登録履歴 ›</a></p>
    <p class="note">PSA10コレクションは、PSA鑑定でグレード10のカードの所持枚数を、通常カードとは別に管理します。掲載カードは${esc(psaCatalog.source)}（${esc(dd(psaCatalog.checkedAt))} 確認）に載っている日本語版のカードです。買取価格は<b>タシカネの買取価格</b>で、市場平均ではありません。「最低保証額」は同店の最低保証と同じ価格（相場ではない可能性）、「強化買取」は期間・数量限定の上乗せ価格です。</p>`;
  const $grid = $main.querySelector('#pgrid');
  let list = [];
  const paint = () => {
    $grid.innerHTML = list.length ? list.slice(0, psaShown).map(psaCellHtml).join('') : '<p class="empty">該当するカードはありません</p>';
    const rest = list.length - Math.min(psaShown, list.length);
    const w = $main.querySelector('#pmorewrap');
    w.classList.toggle('hidden', rest <= 0);
    $main.querySelector('#pmore').textContent = `さらに表示（残り ${fmt(rest)} 件）`;
  };
  const draw = (keep = false) => {
    list = sortPsa(filterPsa(psaCatalog.cards, P(), psaFeed, pf), P(), psaFeed, pf.sort);
    viewerList = list.map((c) => c.id);
    if (!keep) psaShown = PSA_PAGE;
    $main.querySelector('#pinfo').textContent = `${fmt(list.length)} 件が該当（全 ${fmt(psaCatalog.cards.length)} 件）`;
    paint();
  };
  draw(true);
  psaDraw = draw;
  $main.querySelector('#pmore').addEventListener('click', () => { psaShown += PSA_PAGE * 2; paint(); });
  $main.querySelectorAll('[data-pown]').forEach((b) => b.addEventListener('click', () => {
    pf.own = b.dataset.pown;
    $main.querySelectorAll('[data-pown]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  }));
  for (const [sel, k] of [['#pera', 'era'], ['#prar', 'rarity'], ['#pband', 'band'], ['#pkind', 'kind'], ['#psort', 'sort']]) $main.querySelector(sel).addEventListener('change', (e) => { pf[k] = e.target.value; draw(); });
  $main.querySelector('#pq').addEventListener('input', (e) => { pf.q = e.target.value; draw(); });
  $grid.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-pact]');
    if (!btn) return;
    const id = btn.closest('.pcell').dataset.pid;
    if (btn.dataset.pact === 'zoom') openViewer(id, 'psa');
    else if (btn.dataset.pact === 'want') togglePsaWant(id);
    else psaCountAction(id, btn.dataset.pact);
  });
}
$main.addEventListener('click', (e) => { if (e.target.closest('[data-psb=end]')) { e.preventDefault(); endPsaFlow(); } });

async function psaCountAction(id, act) {
  const n = countOf(P(), id);
  if (act === 'inc') applyPsaCount(id, Math.min(MAX_COUNT, n + 1));
  else if (act === 'dec') applyPsaCount(id, Math.max(0, n - 1));
  else if (act === 'edit') {
    const c = psaCatalog.byId.get(id);
    const v = await countDialog({ ...c, name: `PSA10 ${c.name}` }, { unit: '枚', current: n });
    if (v !== null) applyPsaCount(id, v);
  }
}

function applyPsaCount(id, n) {
  if (n === countOf(P(), id)) return;
  try {
    const cur = P();
    setPsa(withSession(cur, setCount(cur, id, n))); // PSA10 の今回の登録（カード・BOX の登録とは別）
  } catch (err) {
    toast(err.message, true);
    return;
  }
  updatePsaCell(id);
  updatePsaHead();
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  persist();
}

function togglePsaWant(id) {
  const on = !isWanted(P(), id);
  try { setPsa(setWant(P(), id, on)); } catch (err) { toast(err.message, true); return; }
  persist();
  updatePsaCell(id);
  if ($viewer.open && $viewer.dataset.id === id) drawViewer(id, viewerFull);
  toast(on ? 'PSA10のほしいカードに登録しました' : 'PSA10のほしいカードから外しました');
}

async function endPsaFlow() {
  const st = sessionStats(P());
  const items = sessionItems(P(), psaCatalog);
  const ok = await confirmDialog({
    title: 'PSA10の今回の登録を終了しますか？',
    body: items.length
      ? `<p data-test="pend-sum">追加 <b>${fmt(st.addedTypes)}</b> 種類・<b class="plus">＋${fmt(st.added)}</b> 枚${st.removed ? `・減少 <b class="minus">${fmt(st.removed)}</b> 枚` : ''}</p><p class="note">この内容を「PSA10登録履歴」に保存します（カード・BOXの登録履歴とは別）。所持枚数は変わりません。</p>`
      : '<p>今回の登録で変わったカードはありません。履歴は作らずに終了します。</p>',
    ok: '終了する',
  });
  if (!ok) return;
  const r = endSession(P(), psaCatalog);
  setPsa(r.state);
  await persist();
  toast(r.entry ? 'PSA10の今回の登録を終了し、PSA10登録履歴に保存しました' : 'PSA10の今回の登録を終了しました');
  route();
}

function psaItemsTable(items) {
  return `<table class="htable"><thead><tr><th>番号</th><th>カード名</th><th>前</th><th>後</th><th>増減</th></tr></thead><tbody>
    ${items.map((x) => `<tr data-id="${esc(x.id)}"><td>${esc(psaCatalog?.byId.get(x.id)?.numberLabel ?? x.number)}</td><td>${esc(x.name || x.id)}</td><td>${x.before}</td><td>${x.after}</td><td class="${x.diff > 0 ? 'plus' : 'minus'}">${x.diff > 0 ? '＋' : '－'}${Math.abs(x.diff)}</td></tr>`).join('')}
  </tbody></table>`;
}

function renderPsaHistory() {
  $title.textContent = 'PSA10登録履歴';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/psa10');
  const hist = P().history ?? [];
  const live = psaCatalog ? sessionItems(P(), psaCatalog) : [];
  $main.innerHTML = `<section class="panel"><p class="note">PSA10の「今回の登録を終了する」で保存した記録です（新しい順）。アプリ内で所持枚数を変えた記録で、購入日の記録ではありません。カード・BOXの登録履歴とは別に管理しています。</p></section>
    ${live.length ? `<section class="panel" data-test="plive"><h2>登録途中（まだ終了していない登録）</h2>${psaItemsTable(live)}<div class="btns"><button type="button" class="btn" data-psb="end">今回の登録を終了する</button></div></section>` : ''}
    ${hist.length ? `<div class="hlist" data-test="phlist">${hist.map((h) => `<a class="hitem" href="#/psa10/history/${esc(h.id)}" data-test="phitem">
        <div class="hdate">${esc(dtFull(h.startedAt))} 〜 ${esc(dtShort(h.endedAt))}</div>
        <div class="hsum">追加 <b>${h.addedTypes}</b> 種類・<span class="plus">＋${h.added} 枚</span>${h.removed ? ` <span class="minus">減少 ${h.removed} 枚</span>` : ''}</div>
        <div class="hser">${h.items.slice(0, 3).map((x) => esc(x.name)).join('・')}${h.items.length > 3 ? ` ほか${h.items.length - 3}種類` : ''}</div></a>`).join('')}</div>`
      : '<section class="panel"><p data-test="phempty">まだPSA10登録履歴はありません。所持枚数を変えたあと「今回の登録を終了する」を押すと、ここに記録されます。</p></section>'}`;
}

function renderPsaHistoryDetail(id) {
  const h = (P().history ?? []).find((x) => x.id === id);
  $title.textContent = 'PSA10登録の内容';
  $back.classList.remove('hidden');
  $back.setAttribute('href', '#/psa10/history');
  if (!h) { $main.innerHTML = '<section class="panel"><p>この登録履歴は見つかりません。</p><p><a href="#/psa10/history">PSA10登録履歴へ ›</a></p></section>'; return; }
  $main.innerHTML = `<section class="panel" data-test="phdetail">
      <dl class="hmeta"><dt>登録日時</dt><dd>${esc(dtFull(h.startedAt))} 〜 ${esc(dtFull(h.endedAt))}</dd>
      <dt>追加</dt><dd><b>${h.addedTypes}</b> 種類・<span class="plus">＋${h.added} 枚</span></dd>${h.removed ? `<dt>減少</dt><dd class="minus">${h.removed} 枚</dd>` : ''}</dl>
      ${psaItemsTable(h.items)}
    </section>`;
}

const PKIND_LABEL = Object.fromEntries(PKINDS);
/** PSA10 の拡大画面（カードの拡大画面と同じ操作：左右・下スワイプ、前／次、閉じる） */
function drawPsaViewer(id, full = false) {
  viewerFull = full;
  const c = psaCatalog.byId.get(id);
  const pi = psaPrice(id);
  const n = countOf(P(), id);
  const d = sessionDelta(P(), id);
  const hist = priceHistory(P(), psaFeed, id).filter((r) => !r.seen || r === priceHistory(P(), psaFeed, id).at(-1));
  const mine = P().prices?.[id] ?? [];
  const ar = c.image && c.imageSize?.w ? c.imageSize.w / c.imageSize.h : 63 / 88;
  const on = isWanted(P(), id);
  const base = c.baseId ? fullCatalog.byId.get(c.baseId) : null;
  $viewer.innerHTML = `<div class="vbody vpsa">
    <div class="vimgwrap" style="--ar:${ar.toFixed(5)};--vreserve:${230 + (d ? 46 : 0) + (c.variant ? 28 : 0)}px">${psaImgHtml(c, true)}</div>
    <div class="vinfo">
      <div class="t"><b data-test="pv-name"><span class="psatag">PSA10</span> ${esc(c.name)}</b><span>${esc(c.numberLabel)}${c.rarity !== 'なし' ? `・${esc(c.rarity)}` : ''}${c.variant ? `・${esc(c.variant)}` : ''}</span></div>
      ${psaQtyHtml(c, 'qty vqty')}
    </div>
    ${d ? `<div class="vsession" data-test="pvsession"><span>登録前 <b>${fmt(n - d)}</b>枚</span><span class="${d > 0 ? 'plus' : 'minus'}">今回 <b>${d > 0 ? '＋' : '－'}${fmt(Math.abs(d))}</b>枚</span><span>現在 <b>${fmt(n)}</b>枚</span></div>` : ''}
    <button type="button" class="btn vwant${on ? ' on' : ''}" data-v="pwant" aria-pressed="${on}" data-test="pvwant">${starSvg(on)}<span>${on ? 'ほしいカードに登録済み' : 'ほしいカードに登録'}</span></button>
    <button type="button" class="btn vclosebar" data-v="close" data-test="vclose-top">× 閉じる</button>
    <section class="vprice" data-test="vprice">
      <div class="vp1"><span class="pl">${pi && !isPsaFeedRec(pi) ? '買取価格（自分で記録）' : 'タシカネのPSA10買取価格'}</span><b class="pv" data-test="vprice-value">${pi ? yen(pi.p) : '価格未取得'}</b>${pi ? changeHtml(pi, true) : ''}</div>
      ${psaKindHtml(pi) ? `<p class="note" data-test="pv-kind">${psaKindHtml(pi)} ${pi.k.includes('g') ? 'タシカネの最低保証額と同じ価格です（相場ではない可能性があります）。' : ''}${pi.k.includes('b') ? '強化買取（期間・数量限定の上乗せ）中の価格です。' : ''}</p>` : ''}
      ${pi ? `<p class="note" data-test="vprice-src">取得元：${esc(pi.src)}・${isPsaFeedRec(pi) ? `${esc(dt(pi.at))} 取得（1店舗の買取価格。市場平均ではありません）` : `${esc(dt(pi.at))} に確認（自分で記録した価格）`}${pi.prev ? `<br>前回（同じ取得元）：${yen(pi.prev.p)}・${esc(dt(pi.prev.at))}` : ''}</p>` : '<p class="note">このカードのPSA10買取価格はまだ取得・記録されていません（0円とは別です）。</p>'}
      <p class="vev" data-test="vprice-eval">評価額（${n}枚 × 買取価格）<b>${pi ? yen(n * pi.p) : '－'}</b></p>
      <div class="seg vperiod" role="group" aria-label="グラフの期間">${PERIODS.map(([p, l]) => `<button type="button" data-v="period" data-p="${p}" aria-pressed="${chartPeriod === p}">${l}</button>`).join('')}</div>
      ${chartHtml(hist, chartPeriod)}
      ${hist.length ? `<details class="vhist"><summary>価格の記録（${hist.length}件）</summary><ul>${[...hist].reverse().map((r) => `<li><span>${esc(dt(r.at))}</span><span>${esc(r.src)}${r.k ? `（${r.k.includes('g') ? '最低保証額' : ''}${r.k === 'gb' ? '・' : ''}${r.k.includes('b') ? '強化買取' : ''}）` : ''}</span><b>${yen(r.p)}</b>${mine.some((m) => m.at === r.at && m.src === r.src) ? `<button type="button" class="btn small" data-v="delprice" data-at="${esc(r.at)}" data-src="${esc(r.src)}" aria-label="この記録を削除">削除</button>` : ''}</li>`).join('')}</ul></details>` : ''}
      <button type="button" class="btn" data-v="addprice">買取価格を記録する</button>
    </section>
    <section class="vprice" data-test="pvinfo"><dl class="hmeta">
      <dt>収録</dt><dd>${esc(c.product ?? '不明')}${c.note ? `<br><small>${esc(c.note)}</small>` : ''}</dd>
      <dt>シリーズ</dt><dd>${esc(psaEraName(c.era))}・${esc(PKIND_LABEL[c.kind] ?? '')}</dd>
      <dt>取得元の表記</dt><dd>${esc(c.title)}</dd>
      ${c.imageRef ? '<dt>画像</dt><dd data-test="pv-ref">通常版参考画像（加工・仕様が違うため、実物の見た目とは異なります。正式な画像を取り込むと差し替わります）</dd>' : ''}
      ${base ? `<dt>通常カード</dt><dd>${esc(base.series)} ${esc(numLabel(base))}（通常カードの画像を共用・所持枚数は別管理）</dd>` : ''}
    </dl></section>
    <div class="vnav">
      <button type="button" class="btn" data-v="prev" ${viewerIndex <= 0 ? 'disabled' : ''}>‹ 前</button>
      <button type="button" class="btn" data-v="next" ${viewerIndex < 0 || viewerIndex >= viewerList.length - 1 ? 'disabled' : ''}>次 ›</button>
    </div>
  </div>`;
  $viewer.dataset.id = id;
}
$viewer.addEventListener('click', (e) => {
  if (viewerMode !== 'psa') return;
  const b = e.target.closest('button[data-pact]');
  if (b) { psaCountAction($viewer.dataset.id, b.dataset.pact); return; }
  if (e.target.closest('[data-v=pwant]')) togglePsaWant($viewer.dataset.id);
});

/** 保存・設定：PSA10 の価格・記録 */
function psaSettingsHtml() {
  if (!psaCatalog) return '';
  const imgs = psaCatalog.cards.filter((c) => c.image && !c.imageRef).length;
  const refs = psaCatalog.cards.filter((c) => c.imageRef).length;
  const shared = psaCatalog.cards.filter((c) => c.baseId).length;
  const prices = Object.values(P().prices ?? {}).reduce((n, l) => n + l.length, 0);
  return `<section class="panel" data-test="psettings">
      <h2>PSA10の買取価格</h2>
      <p id="psastate" class="note" data-test="psastate">${psaFeedStateHtml()}</p>
      <div class="btns"><button type="button" class="btn" id="psafetch" data-test="psafetch">PSA10の買取価格を今すぐ確認</button><a class="btn" href="#/psa10/history">PSA10登録履歴を見る</a></div>
      <ul class="pkstat">
        <li>掲載カード<b data-test="pcount">${fmt(psaCatalog.cards.length)} 種類</b></li>
        <li>画像<b data-test="pimgcount">${fmt(imgs)} 種類（通常カードと共用 ${fmt(shared)}）</b></li>
        <li>通常版参考画像<b data-test="prefcount">${fmt(refs)} 種類</b></li>
        <li>画像未取得<b data-test="pnoimgcount">${fmt(psaCatalog.cards.length - imgs - refs)} 種類</b></li>
        <li>手動で記録したPSA10の買取価格<b data-test="pprices">${prices} 件</b></li>
        <li>PSA10登録履歴<b>${(P().history ?? []).length} 件</b></li>
      </ul>
      <p class="note">買取価格はタシカネ（PSA10買取表）の価格を、通常カードと同じ合言葉で暗号化して受け取ります。1店舗の買取価格で、市場平均ではありません。取得元のアクセス制限や利用条件の変更があったときは、自動取得を止めます（前回の価格はそのまま残ります）。</p>
    </section>`;
}
document.addEventListener('click', (e) => { if (e.target.closest('#psafetch')) refreshPsaFeed(true); });

// ---------- Service Worker ----------

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then(() => {
    if (location.hash === '#/settings') setTimeout(refreshOfflineState, 1500);
  }).catch(() => {});
}

// テスト用に公開
window.__pcc = { get state() { return state; }, get catalog() { return catalog; }, get fullCatalog() { return fullCatalog; }, get feed() { return feed; }, get boxCatalog() { return boxCatalog; }, get psaCatalog() { return psaCatalog; }, get psaFeed() { return psaFeed; }, saved: () => saveChain };

boot();
