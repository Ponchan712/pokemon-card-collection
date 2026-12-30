// Google Drive の画像集の同期（Ver.2.2.0）
// - 権限は drive.file だけ（このアプリで作った・選んだ画像集だけを読む。ほかのファイルは見えない）
// - 接続：Google のログイン画面へ移動して戻る方式（OAuth 2.0 の JavaScript 向けの方式）。iPhone のホーム画面アプリでも同じ画面の中で完結する
// - アクセストークン（1時間で期限切れ）はこの端末の中だけに保存し、ほかへ送らない。秘密情報はこのファイルにない（クライアントIDは公開してよい値）
// - 画像集のダウンロード：見出しだけ先に読み、この端末にない画像・変わった画像だけを、範囲指定で少しずつ（8MB ずつ）取得して保存する
//   → 1GB の画像集でも一度にメモリへ載せない。途中で止まっても、保存済みの画像は残り、次は続きから
import { sniffImageType } from './core.js';

export const DRIVE_KINDS = [
  { kind: 'cards', label: '通常カード' },
  { kind: 'psa10', label: 'PSA10' },
  { kind: 'box', label: 'BOX' },
  { kind: 'zukan', label: '図鑑' },
];
const LS = 'pcc-drive';
const LS_PENDING = 'pcc-drive-pending';
const LS_STATE = 'pcc-drive-oauth-state';
const CHUNK = 8 * 1024 * 1024;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const PACK_MAGIC = 'PCCPACK1';
const HASH_URL = () => new URL('images/drive-hashes.json', location.href).href;

export class DriveAuthError extends Error {}
export class DriveNetError extends Error {}

let CFG = null;
/** 設定（data/drive-config.json）。PCのテスト環境（127.0.0.1）だけ、テスト用の接続先に置き換えられる */
export async function driveConfig() {
  if (CFG) return CFG;
  let c = {};
  try {
    const r = await fetch('data/drive-config.json', { cache: 'no-cache' });
    if (r.ok) c = await r.json();
  } catch {}
  if (/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) {
    try { Object.assign(c, JSON.parse(localStorage.getItem('pcc-drive-test') ?? '{}')); } catch {}
  }
  CFG = {
    clientId: c.clientId ?? '', apiKey: c.apiKey ?? '', appId: c.appId ?? '',
    authUrl: c.authUrl ?? 'https://accounts.google.com/o/oauth2/v2/auth',
    api: c.api ?? 'https://www.googleapis.com',
    revokeUrl: c.revokeUrl ?? 'https://oauth2.googleapis.com/revoke',
    folderName: c.folderName ?? 'ポケカコレクション',
  };
  CFG.ready = !!CFG.clientId;
  return CFG;
}

// ---------- この端末の接続状態 ----------
export function driveState() {
  try { return JSON.parse(localStorage.getItem(LS) ?? 'null') ?? { files: {} }; } catch { return { files: {} }; }
}
function saveDriveState(s) { localStorage.setItem(LS, JSON.stringify(s)); }
export const tokenValid = (s = driveState()) => !!(s.token && s.exp > Date.now() + 60 * 1000);
export const isConnected = (s = driveState()) => !!s.connectedAt;

/** Google の接続画面へ移動する。戻ってきたら handleAuthRedirect が受け取る。pending＝戻ったあとに続ける操作 */
export async function startAuth({ silent = false, pending = null } = {}) {
  const c = await driveConfig();
  const st = crypto.getRandomValues(new Uint32Array(4)).join('-');
  localStorage.setItem(LS_STATE, st);
  if (pending) localStorage.setItem(LS_PENDING, JSON.stringify({ ...pending, at: Date.now() }));
  const s = driveState();
  const q = new URLSearchParams({ client_id: c.clientId, redirect_uri: new URL('./', location.href).href, response_type: 'token', scope: SCOPE, include_granted_scopes: 'true', state: st });
  if (silent) q.set('prompt', 'none');
  if (s.email) q.set('login_hint', s.email);
  location.assign(`${c.authUrl}?${q}`);
}

/**
 * 起動時：Google の接続画面から戻ってきたか（#access_token=…）。戻ってきたら保存して、URL を設定画面に戻す。
 * 戻り値：{ ok, error, pending }（戻ってきていなければ null）
 */
export async function handleAuthRedirect() {
  const h = location.hash;
  if (!/^#(access_token|error)=|[#&](access_token|error)=/.test(h) || h.startsWith('#/')) return null;
  const q = new URLSearchParams(h.slice(1));
  const expect = localStorage.getItem(LS_STATE);
  localStorage.removeItem(LS_STATE);
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem(LS_PENDING) ?? 'null'); } catch {}
  localStorage.removeItem(LS_PENDING);
  if (pending && Date.now() - pending.at > 15 * 60 * 1000) pending = null;
  history.replaceState(null, '', `${location.pathname}${location.search}#/settings`);
  if (!expect || q.get('state') !== expect) return { ok: false, error: 'state', pending: null };
  if (q.get('error')) return { ok: false, error: q.get('error'), pending };
  const s = driveState();
  s.token = q.get('access_token');
  s.exp = Date.now() + Number(q.get('expires_in') ?? 3600) * 1000;
  s.connectedAt ??= new Date().toISOString();
  saveDriveState(s);
  try {
    const me = await api('/drive/v3/about?fields=user(emailAddress,displayName)');
    s.email = me.user?.emailAddress ?? s.email;
    s.name = me.user?.displayName ?? s.name;
    saveDriveState(s);
  } catch {}
  return { ok: true, pending };
}

/** 接続を解除：この端末のトークンを消し、Google 側の許可も取り消す（取り込んだ画像はそのまま残る） */
export async function disconnect() {
  const c = await driveConfig();
  const s = driveState();
  if (s.token) { try { await fetch(`${c.revokeUrl}?token=${encodeURIComponent(s.token)}`, { method: 'POST', mode: 'cors' }); } catch {} }
  localStorage.removeItem(LS);
}

async function api(pathq, opt = {}) {
  const c = await driveConfig();
  const s = driveState();
  if (!tokenValid(s)) throw new DriveAuthError('expired');
  let r;
  try {
    r = await fetch(`${c.api}${pathq}`, { ...opt, cache: 'no-store', headers: { Authorization: `Bearer ${s.token}`, ...(opt.headers ?? {}) } });
  } catch (e) {
    throw new DriveNetError(e?.message ?? 'network');
  }
  if (r.status === 401) throw new DriveAuthError('401');
  if (!r.ok) throw new Error(`Google Drive の応答：${r.status}`);
  return r.json();
}

/** この端末で使える画像集（このアプリで作った・選んだもの）。種類ごとに一番新しいもの */
export async function listPacks() {
  // drive.file の権限では、このアプリで作った・選んだファイルしか返らない（ほかのファイルは見えない）
  const q = "trashed = false and name contains '.pccpack'";
  const r = await api(`/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('files(id,name,size,md5Checksum,version,modifiedTime,properties,owners(displayName,emailAddress))')}&pageSize=100&spaces=drive&includeItemsFromAllDrives=true&supportsAllDrives=true`);
  const out = {};
  for (const f of r.files ?? []) {
    const k = f.properties?.pccKind ?? kindFromName(f.name);
    if (!DRIVE_KINDS.some((x) => x.kind === k)) continue;
    if (!out[k] || f.modifiedTime > out[k].modifiedTime) out[k] = f;
  }
  return out;
}

/** 名前から画像集の種類を判断（PON IMAGE COLLECTOR 以外で置いた画像集のため。ツールで置いたものは properties.pccKind） */
export const kindFromName = (n = '') => (/PSA10/.test(n) ? 'psa10' : /BOX/.test(n) ? 'box' : /図鑑/.test(n) ? 'zukan' : /画像集/.test(n) ? 'cards' : null);

/** 画像集が前回の取り込みから変わったか（ファイルID・版・MD5 で判定。完了していなければ「続きから」） */
export function packStatus(kind, f, s = driveState()) {
  const was = s.files?.[kind];
  if (!f) return 'none';
  if (!was) return 'new';
  if (was.id === f.id && was.version === f.version && was.md5 === f.md5Checksum && was.complete) return 'latest';
  return was.id === f.id && was.version === f.version && !was.complete ? 'resume' : 'update';
}

// ---------- 範囲を指定してダウンロード（再試行つき） ----------
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function getRange(fileId, a, b, signal) {
  const c = await driveConfig();
  let last = null;
  for (let i = 0; i < 4; i++) {
    if (signal?.aborted) throw new DriveNetError('aborted');
    const s = driveState();
    if (!tokenValid(s)) throw new DriveAuthError('expired');
    try {
      const r = await fetch(`${c.api}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${s.token}`, Range: `bytes=${a}-${b}` }, cache: 'no-store', signal });
      if (r.status === 401) throw new DriveAuthError('401');
      if (r.status === 403 || r.status === 404) throw new Error(r.status === 404 ? 'Google Drive の画像集が見つかりません（削除された・共有が解除された可能性があります）' : 'Google Drive の画像集を読む権限がありません');
      if (r.status === 429 || r.status >= 500) throw new DriveNetError(`status ${r.status}`);
      if (r.status !== 206 && !(r.status === 200 && a === 0)) throw new DriveNetError(`status ${r.status}`);
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length < b - a + 1) throw new DriveNetError('short');
      return buf.length > b - a + 1 ? buf.subarray(0, b - a + 1) : buf;
    } catch (e) {
      if (e instanceof DriveAuthError || !(e instanceof DriveNetError || e instanceof TypeError || e?.name === 'TypeError')) throw e;
      last = e;
      await wait([800, 2500, 6000][i] ?? 6000);
    }
  }
  throw new DriveNetError(last?.message ?? 'network');
}

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));

async function loadHashes(cache) {
  try { const r = await cache.match(HASH_URL()); return r ? await r.json() : {}; } catch { return {}; }
}
const saveHashes = (cache, h) => cache.put(HASH_URL(), new Response(JSON.stringify(h), { headers: { 'Content-Type': 'application/json' } }));

/**
 * 1つの画像集を取り込む。
 * validate(h, base, size) → { images }：アプリの画像パックの検査（readPackHeader と同じ条件）
 * cached：この端末にある画像の場所（Set）
 * onProgress({ phase, done, need, total, skipped, bytes, bytesNeed })
 */
export async function syncPack(kind, f, { cacheName, validate, cached, onProgress, signal }) {
  const size = Number(f.size);
  const lead = await getRange(f.id, 0, 11, signal);
  if (new TextDecoder().decode(lead.subarray(0, 8)) !== PACK_MAGIC) throw new Error('Google Drive のファイルが画像集ではありません');
  const len = new DataView(lead.buffer, lead.byteOffset, 12).getUint32(8, true);
  if (len <= 0 || len > 4 * 1024 * 1024) throw new Error('画像集が壊れています');
  let h;
  try { h = JSON.parse(new TextDecoder().decode(await getRange(f.id, 12, 12 + len - 1, signal))); } catch (e) { if (e instanceof DriveAuthError || e instanceof DriveNetError) throw e; throw new Error('画像集が壊れています（見出しを読めません）'); }
  const base = 12 + len;
  const { images } = validate(h, base, size);
  const cache = await caches.open(cacheName);
  const hashes = await loadHashes(cache);
  // 1. 取り込む必要のある画像（この端末に同じ画像があれば取得しない）
  onProgress?.({ phase: 'check', done: 0, need: 0, total: images.length, skipped: 0, bytes: 0, bytesNeed: 0 });
  const need = [];
  let skipped = 0, checked = 0;
  for (const x of images) {
    const url = new URL(x.path, location.href).href;
    let same = false;
    if (x.h && cached.has(x.path)) {
      if (hashes[x.path] === x.h) same = true;
      else {
        // 以前に手動で取り込んだ画像：中身を確かめて、同じなら取得しない
        try {
          const r = await cache.match(url);
          if (r) { const b = await r.arrayBuffer(); if (b.byteLength === x.size && (await sha256(b)) === x.h) { same = true; hashes[x.path] = x.h; } }
        } catch {}
      }
    }
    if (same) skipped++;
    else need.push(x);
    if (++checked % 200 === 0) onProgress?.({ phase: 'check', done: checked, need: need.length, total: images.length, skipped, bytes: 0, bytesNeed: 0 });
  }
  // 2. 続いている画像をまとめて、8MB ずつ範囲指定で取得
  need.sort((a, b) => a.offset - b.offset);
  const runs = [];
  for (const x of need) {
    const r = runs.at(-1);
    if (r && r.end === x.offset && r.bytes + x.size <= CHUNK) { r.items.push(x); r.end += x.size; r.bytes += x.size; }
    else runs.push({ start: x.offset, end: x.offset + x.size, bytes: x.size, items: [x] });
  }
  const bytesNeed = need.reduce((n, x) => n + x.size, 0);
  let done = 0, bytes = 0;
  onProgress?.({ phase: 'download', done, need: need.length, total: images.length, skipped, bytes, bytesNeed });
  for (const r of runs) {
    const buf = await getRange(f.id, base + r.start, base + r.end - 1, signal);
    for (const x of r.items) {
      const part = buf.subarray(x.offset - r.start, x.offset - r.start + x.size);
      if (sniffImageType(part.subarray(0, 12)) !== x.type) throw new Error(`画像集の中身が正しくありません（${x.path.slice(0, 40)}：画像の形式が違います）`);
      if (x.h && (await sha256(part)) !== x.h) throw new DriveNetError('画像集が途中で更新されたか、通信で壊れました');
      await cache.put(new URL(x.path, location.href).href, new Response(new Blob([part], { type: x.type }), { headers: { 'Content-Type': x.type, 'Content-Length': String(x.size) } }));
      if (x.h) hashes[x.path] = x.h;
      done++;
      bytes += x.size;
    }
    await saveHashes(cache, hashes); // 途中で止まっても、ここまでの分は次回取得しない
    onProgress?.({ phase: 'download', done, need: need.length, total: images.length, skipped, bytes, bytesNeed });
  }
  if (skipped) await saveHashes(cache, hashes);
  return { total: images.length, fetched: done, skipped, bytes, header: h };
}

/** 取り込みの記録（この端末）：途中なら complete:false（次は続きから） */
export function recordSync(kind, f, complete, extra = {}) {
  const s = driveState();
  s.files ??= {};
  s.files[kind] = { id: f.id, name: f.name, version: f.version, md5: f.md5Checksum, modifiedTime: f.modifiedTime, size: Number(f.size), complete, at: new Date().toISOString(), ...extra };
  saveDriveState(s);
}

// ---------- Google Picker（初回：共有された画像集を選んで、このアプリが読めるようにする） ----------
let pickerLoaded = null;
function loadPicker() {
  pickerLoaded ??= new Promise((ok, ng) => {
    const sc = document.createElement('script');
    sc.src = 'https://apis.google.com/js/api.js';
    sc.onload = () => window.gapi.load('picker', { callback: ok, onerror: ng });
    sc.onerror = () => ng(new Error('Google Picker を読み込めません（通信を確認してください）'));
    document.head.appendChild(sc);
  });
  return pickerLoaded;
}
/** 画像集を選ぶ（複数可）。選んだファイルの ID の配列を返す（閉じたら []） */
export async function pickPacks() {
  const c = await driveConfig();
  const s = driveState();
  if (!tokenValid(s)) throw new DriveAuthError('expired');
  await loadPicker();
  const P = window.google.picker;
  return new Promise((ok) => {
    const shared = new P.DocsView(P.ViewId.DOCS).setMode(P.DocsViewMode.LIST).setQuery('pccpack').setOwnedByMe(false).setIncludeFolders(true);
    const mine = new P.DocsView(P.ViewId.DOCS).setMode(P.DocsViewMode.LIST).setQuery('pccpack').setOwnedByMe(true);
    const b = new P.PickerBuilder().addView(shared).addView(mine).enableFeature(P.Feature.MULTISELECT_ENABLED).setOAuthToken(s.token).setLocale('ja').setTitle('画像集（.pccpack）を選んでください')
      .setCallback((d) => { if (d.action === P.Action.PICKED) ok((d.docs ?? []).map((x) => x.id)); else if (d.action === P.Action.CANCEL) ok([]); });
    if (c.apiKey) b.setDeveloperKey(c.apiKey);
    if (c.appId) b.setAppId(c.appId);
    b.build().setVisible(true);
  });
}

/** この端末の画像を削除したとき：次の更新で取り込み直すよう、取り込みの記録を「途中」に戻す（kind 省略で全部） */
export function forgetDriveSync(kind = null) {
  const s = driveState();
  if (!s.files) return;
  for (const k of Object.keys(s.files)) if (!kind || k === kind) s.files[k].complete = false;
  saveDriveState(s);
}
