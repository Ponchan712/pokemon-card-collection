// ポケモンカードコレクション — データ・集計・保存・バックアップ
// 画面（app.js）から切り離し、Node.js でもテストできるようにしている（DOM に依存しない）。

export const APP_ID = 'pokemon-card-collection';
/**
 * 保存形式の版。
 *  1（Ver.1.5.1まで）：owned[カード管理ID] = true（所持・未所持だけ）
 *  2（Ver.1.6.0から）：counts[カード管理ID] = 所持枚数（1以上の整数。0枚は記録しない）
 * どちらもカード管理IDで記録するので、カード一覧の並びや追加に影響されない
 */
export const FORMAT_VERSION = 2;
/** カード管理IDの形式：シリーズコード-カード番号（例 M5-001、M6a-176）。同じ番号が複数ある場合は末尾に -公式ID */
export const CARD_ID_RE = /^[A-Za-z0-9]+-[A-Za-z0-9]+(?:-\d+)?$/;
const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
/** 1種類あたりの上限枚数（入力ミスで桁違いの数字が入るのを防ぐ） */
export const MAX_COUNT = 9999;

/**
 * 保存データ
 * counts[カード管理ID] = 所持枚数（記録がなければ 0枚＝未所持）
 * カード一覧にないIDの所持情報も消さずに残す（集計対象外）。シリーズの入れ替えや更新で一時的に一覧から外れても失わない。
 */
export function emptyState() {
  return { app: APP_ID, version: FORMAT_VERSION, updatedAt: null, counts: {} };
}

// ---------- カード一覧 ----------

/** カード番号の並べ替え（数字部分で比較、同じなら文字列で比較） */
export function compareNumber(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
  return String(a).localeCompare(String(b), 'ja');
}

/**
 * cards.json を検証して、画面で使う形に整える。
 * 重複ID・欠けた項目があれば Error を投げる（壊れたデータで所持情報を上書きしない）。
 */
export function prepareCatalog(raw) {
  if (!raw || !Array.isArray(raw.series)) throw new Error('カードデータの形式が正しくありません。');
  const ids = new Set();
  const series = [...raw.series].sort((a, b) => a.order - b.order).map((s) => {
    if (!s.code || !s.name || !Array.isArray(s.cards)) throw new Error(`シリーズ「${s.code ?? '?'}」のデータが壊れています。`);
    // sort があればそれを優先（番号のないカードの位置指定）、なければカード番号順
    const key = (c) => (typeof c.sort === 'number' ? c.sort : null);
    const cards = [...s.cards].sort((a, b) => (key(a) !== null && key(b) !== null ? key(a) - key(b) : 0)
      || compareNumber(a.number, b.number) || String(a.id).localeCompare(String(b.id)));
    for (const c of cards) {
      if (!c.id || !CARD_ID_RE.test(c.id) || !c.number || !c.name || !c.rarity) throw new Error(`カード「${c.id ?? '?'}」のデータが壊れています。`);
      if (ids.has(c.id)) throw new Error(`カード管理ID「${c.id}」が重複しています。`);
      ids.add(c.id);
    }
    return { ...s, cards };
  });
  const byId = new Map();
  for (const s of series) for (const c of s.cards) byId.set(c.id, c);
  return { ...raw, series, byId };
}

// ---------- 集計 ----------

/** 所持枚数（記録がなければ 0） */
export function countOf(state, id) {
  const n = state.counts[id];
  return Number.isInteger(n) && n > 0 ? n : 0;
}
/** 1枚以上で所持済み */
export const isOwned = (state, id) => countOf(state, id) >= 1;
/** 2枚以上で重複カード */
export const isDupe = (state, id) => countOf(state, id) >= 2;

/**
 * 達成率（%）。小数第1位で四捨五入（8/12 → 66.7）。
 * 全種類そろっていないときは 100 にしない（99.95% 以上でも 99.9）。重複枚数は数えないので 100 を超えない
 */
export function rateOf(owned, total) {
  if (!total) return 0;
  const r = Math.round((owned / total) * 1000) / 10;
  return owned < total ? Math.min(r, 99.9) : 100;
}

/**
 * カードの集計
 * owned＝1枚以上持っている種類数／missing＝全種類−owned／copies＝所持枚数の合計／dupes＝各カードの2枚目以降の枚数の合計
 */
export function statsOf(state, cards) {
  let owned = 0, copies = 0, dupes = 0;
  for (const c of cards) {
    const n = countOf(state, c.id);
    if (n > 0) { owned++; copies += n; dupes += n - 1; }
  }
  const total = cards.length;
  return { owned, total, missing: total - owned, copies, dupes, rate: rateOf(owned, total), complete: total > 0 && owned === total };
}

export const seriesStats = (state, series) => statsOf(state, series.cards);
export const allCards = (catalog) => catalog.series.flatMap((s) => s.cards);
export const totals = (catalog, state) => statsOf(state, allCards(catalog));

/** シリーズ内のレアリティ（カードデータにあるものだけ。表示順は rarityOrder に従い、ないものは後ろ） */
export function raritiesOf(cards, rarityOrder = []) {
  const set = [...new Set(cards.map((c) => c.rarity))];
  const idx = (r) => { const i = rarityOrder.indexOf(r); return i < 0 ? 999 : i; };
  return set.sort((a, b) => idx(a) - idx(b) || a.localeCompare(b));
}

/** レアリティ別の集計。カードデータのレアリティをそのまま使い、別のレアリティをまとめない（C と U も別） */
export function rarityStats(state, cards, rarityOrder = []) {
  return raritiesOf(cards, rarityOrder).map((rarity) => ({ rarity, ...statsOf(state, cards.filter((c) => c.rarity === rarity)) }));
}

/** 一覧にないIDの所持記録（集計対象外として保持しているもの） */
export function orphanIds(catalog, state) {
  return Object.keys(state.counts).filter((id) => countOf(state, id) > 0 && !catalog.byId.has(id));
}

// ---------- 検索・絞り込み ----------

/** 検索用：全角/半角・大文字/小文字・ひらがな/カタカナ・空白の違いを無視 */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60))
    .replace(/\s+/g, '');
}

/**
 * filter.own：'all' | 'owned'（1枚以上）| 'missing'（0枚）| 'dupes'（2枚以上）
 * filter.rarity：'' なら全レアリティ
 * filter.q：カード名・カード番号（数字だけなら番号の一致："12" → 012。"012/081" の形でも可）
 */
export function filterCards(cards, state, filter = {}) {
  const own = filter.own ?? 'all';
  const rarity = filter.rarity ?? '';
  const q = normalize(filter.q ?? '');
  const qNum = /^\d+$/.test(q) ? parseInt(q, 10) : null;
  return cards.filter((c) => {
    const n = countOf(state, c.id);
    if (own === 'owned' && n < 1) return false;
    if (own === 'missing' && n > 0) return false;
    if (own === 'dupes' && n < 2) return false;
    if (rarity && c.rarity !== rarity) return false;
    if (q) {
      const name = normalize(c.name);
      const num = normalize(c.number);
      const full = normalize(`${c.number}/${c.numberTotal ?? ''}`);
      // 数字だけなら番号の一致（"12" → 012）。それ以外はカード名・番号表記の部分一致
      const hit = qNum !== null
        ? parseInt(c.number, 10) === qNum || name.includes(q)
        : name.includes(q) || num.includes(q) || full.includes(q);
      if (!hit) return false;
    }
    return true;
  });
}

// ---------- 編集 ----------

/**
 * 枚数の入力を確かめる。0〜MAX_COUNT の整数だけを受け付け、それ以外は null。
 * 全角数字・前後の空白は許す（「３」→ 3）。負数・小数・指数表記・数字以外は不可
 */
export function parseCount(text) {
  const s = String(text ?? '').normalize('NFKC').trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n <= MAX_COUNT ? n : null;
}

/** 所持枚数を設定する（0 で未所持＝記録を消す）。不正な値は Error（保存データを変えない） */
export function setCount(state, id, n) {
  if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new Error('カード管理IDが正しくありません。');
  if (!Number.isInteger(n) || n < 0 || n > MAX_COUNT) throw new Error(`枚数は 0〜${MAX_COUNT} の整数で入力してください。`);
  const counts = { ...state.counts };
  if (n === 0) delete counts[id];
  else counts[id] = n;
  return { ...state, counts };
}

/** 1枚増やす・減らす（0未満・上限以上にはしない） */
export function addCount(state, id, delta) {
  const n = Math.max(0, Math.min(MAX_COUNT, countOf(state, id) + delta));
  return setCount(state, id, n);
}

/** 未所持 ⇔ 1枚 の切り替え */
export const toggleOwned = (state, id) => setCount(state, id, isOwned(state, id) ? 0 : 1);

/** 全解除。series を渡すとそのシリーズだけ。一覧にないIDの記録は残す */
export function clearOwned(state, catalog, seriesCode = null) {
  const counts = { ...state.counts };
  for (const s of catalog.series) {
    if (seriesCode && s.code !== seriesCode) continue;
    for (const c of s.cards) delete counts[c.id];
  }
  return { ...state, counts };
}

// ---------- バックアップ ----------

/** 所持枚数を ID 順に並べたもの（1枚以上だけ） */
function sortedCounts(state) {
  const out = {};
  for (const id of Object.keys(state.counts).sort()) if (countOf(state, id) > 0) out[id] = state.counts[id];
  return out;
}

export function exportBackup(state, catalog) {
  const t = totals(catalog, state);
  return JSON.stringify(
    {
      app: APP_ID,
      version: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      dataVersion: catalog.dataVersion ?? null,
      summary: {
        owned: t.owned, total: t.total, copies: t.copies, dupes: t.dupes,
        series: catalog.series.map((s) => ({ code: s.code, ...seriesStats(state, s) })),
      },
      counts: sortedCounts(state),
    },
    null,
    1,
  );
}

/**
 * 旧形式（version 1）の所持データ（ID一覧 または ID→true/false）を枚数に直す：所持＝1枚。
 * 不正な値は Error
 */
function countsFromV1(owned) {
  let ids;
  if (Array.isArray(owned)) {
    ids = owned;
  } else if (owned && typeof owned === 'object') {
    ids = [];
    for (const [k, v] of Object.entries(owned)) {
      if (typeof v !== 'boolean') throw new Error('バックアップの中身が壊れています（所持フラグが true/false ではありません）。');
      if (v) ids.push(k);
    }
  } else {
    throw new Error('バックアップの中身が壊れています（所持データがありません）。');
  }
  const counts = {};
  for (const id of ids) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new Error(`バックアップの中身が壊れています（不正なカード管理ID：${String(id).slice(0, 30)}）。`);
    counts[id] = 1;
  }
  return counts;
}

/** 新形式（version 2）の枚数データを確かめる。1件でも不正があれば Error（一部だけ読み込むことはしない） */
function countsFromV2(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('バックアップの中身が壊れています（所持枚数のデータがありません）。');
  const counts = {};
  for (const [id, n] of Object.entries(raw)) {
    if (!CARD_ID_RE.test(id)) throw new Error(`バックアップの中身が壊れています（不正なカード管理ID：${id.slice(0, 30)}）。`);
    if (!Number.isInteger(n) || n < 0 || n > MAX_COUNT) throw new Error(`バックアップの中身が壊れています（${id} の枚数が正しくありません：${String(n).slice(0, 20)}）。`);
    if (n > 0) counts[id] = n;
  }
  return counts;
}

/**
 * バックアップファイルを検証する（この時点では保存データを変更しない）。
 * 失敗時は日本語メッセージの Error を投げる。
 * 旧形式（version 1：owned）・新形式（version 2：counts）のどちらも読める。旧形式の所持は1枚として読む
 */
export function parseBackup(text, catalog) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('ファイルが空です。');
  if (text.length > MAX_BACKUP_BYTES) throw new Error('ファイルが大きすぎます（5MBまで）。');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('JSONファイルとして読み込めませんでした。');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('対応していないファイルです。');
  if (raw.app !== APP_ID) throw new Error('ポケモンカードコレクションのバックアップではありません。');
  if (!Number.isInteger(raw.version) || raw.version < 1) throw new Error('バックアップの形式が分かりません。');
  if (raw.version > FORMAT_VERSION) throw new Error('新しい版のアプリで作られたバックアップです。アプリを更新してから読み込んでください。');
  const counts = raw.version === 1 ? countsFromV1(raw.owned) : countsFromV2(raw.counts);
  const state = { ...emptyState(), counts };
  const ids = Object.keys(counts);
  const known = ids.filter((id) => catalog.byId.has(id));
  return {
    state,
    format: raw.version,
    ownedCount: ids.length,
    knownCount: known.length,
    unknownCount: ids.length - known.length,
    copies: known.reduce((n, id) => n + counts[id], 0),
    dupes: known.reduce((n, id) => n + counts[id] - 1, 0),
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : null,
  };
}

/**
 * 保存データ（端末内）を最新形式にそろえる。読めないものは null。
 * 旧形式（version 1）は所持＝1枚に直し、legacy: true を付ける（移行が必要なしるし）
 */
export function upgradeState(raw) {
  if (!raw || raw.app !== APP_ID) return null;
  if (raw.version === FORMAT_VERSION) {
    if (!raw.counts || typeof raw.counts !== 'object' || Array.isArray(raw.counts)) return null;
    const counts = {};
    for (const [k, v] of Object.entries(raw.counts)) if (CARD_ID_RE.test(k) && Number.isInteger(v) && v > 0 && v <= MAX_COUNT) counts[k] = v;
    return { ...emptyState(), updatedAt: raw.updatedAt ?? null, migratedAt: raw.migratedAt ?? null, counts };
  }
  if (raw.version > FORMAT_VERSION) return null; // 新しい版のデータは読まない（壊さない）
  if (!raw.owned || typeof raw.owned !== 'object' || Array.isArray(raw.owned)) return null;
  const counts = {};
  for (const [k, v] of Object.entries(raw.owned)) if (v === true && CARD_ID_RE.test(k)) counts[k] = 1;
  return { ...emptyState(), updatedAt: raw.updatedAt ?? null, counts, legacy: true };
}

/**
 * 端末内の候補（IndexedDB・localStorage）から使うデータを選ぶ。新しい方を使う。
 * 一番新しいのが旧形式で、新形式の控えもある場合（古い版の画面で操作した場合など）は、
 * 旧形式で所持の記録があるカードは新形式の枚数（なければ1枚）を引き継ぎ、旧形式で未所持のカードは0枚にする。
 * → 登録した枚数が1枚に戻らない
 */
export function pickState(cands) {
  const list = cands.filter(Boolean).sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  if (!list.length) return null;
  const top = list[0];
  if (!top.legacy) return top;
  const v2 = list.find((s) => !s.legacy);
  if (!v2) return top;
  const counts = {};
  for (const id of Object.keys(top.counts)) counts[id] = Math.max(1, countOf(v2, id));
  return { ...top, counts };
}

/** 端末に保存する形。古い版（Ver.1.5.1まで）の画面でも所持・未所持が読めるよう owned も書く */
export function toStored(state) {
  const { legacy, ...rest } = state;
  const owned = {};
  for (const id of Object.keys(rest.counts)) if (countOf(rest, id) > 0) owned[id] = true;
  return { ...rest, app: APP_ID, version: FORMAT_VERSION, owned };
}

// ---------- 端末への保存（IndexedDB ＋ localStorage の二重保存） ----------

export class Store {
  constructor(name = 'pokemon_card_collection') {
    this.name = name;
    this.lsKey = name + '__state';
    this.lsV1Key = name + '__v1backup';
    this._db = null;
  }

  async _open() {
    if (this._db) return this._db;
    if (!('indexedDB' in globalThis)) return null;
    this._db = await new Promise((resolve) => {
      let req;
      try {
        req = indexedDB.open(this.name, 1);
      } catch {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // プライベートブラウズ等で使えない場合は localStorage のみ
      req.onblocked = () => resolve(null);
    });
    return this._db;
  }

  async _get(key) {
    const db = await this._open();
    if (!db) return undefined;
    return new Promise((resolve) => {
      const req = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(undefined);
    });
  }

  async _put(key, value) {
    const db = await this._open();
    if (!db) return false;
    return new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = () => resolve(true); // ここで保存が確定
      tx.onerror = tx.onabort = () => resolve(false);
    });
  }

  /** 保存されている生のデータ（IndexedDB・localStorage） */
  async _raw() {
    const fromIdb = await this._get('state');
    let fromLs = null;
    try {
      fromLs = JSON.parse(localStorage.getItem(this.lsKey) ?? 'null');
    } catch {}
    return [fromIdb, fromLs];
  }

  /**
   * 読み込む。何もなければ null。
   * 旧形式（所持・未所持）だけのときは、新形式（所持枚数）へ移行する：
   *  1. 移行前のデータを端末内に控える（控えは最初の1回だけ作り、上書きしない）
   *  2. 所持＝1枚に直して新形式で保存
   * 控えを作れなかったときは保存せず（旧データを残したまま）、画面では新形式で表示する
   * 戻り値：{ state, migration: null | { count, at, backedUp, saved } }
   */
  async load() {
    const raws = await this._raw();
    const state = pickState(raws.map(upgradeState));
    if (!state) return null;
    if (!state.legacy) return { state, migration: null };
    const at = new Date().toISOString();
    const rawV1 = raws.find((r) => r && r.app === APP_ID && r.version !== FORMAT_VERSION) ?? null;
    let backedUp = !!(await this.v1Backup());
    if (!backedUp) backedUp = await this._keepV1(rawV1, at);
    let saved = false, next = { ...state };
    delete next.legacy;
    next.migratedAt = at;
    if (backedUp) {
      try {
        next = (await this.save(next)).state;
        saved = true;
      } catch {}
    }
    return { state: next, migration: { count: Object.keys(state.counts).length, at, backedUp, saved } };
  }

  async _keepV1(raw, at) {
    if (!raw) return false;
    const item = { at, state: raw };
    const idb = await this._put('backup-v1', item);
    let ls = false;
    try {
      localStorage.setItem(this.lsV1Key, JSON.stringify(item));
      ls = true;
    } catch {}
    return idb || ls;
  }

  /** 移行前（旧形式）の控え。なければ null */
  async v1Backup() {
    const a = await this._get('backup-v1');
    if (a) return a;
    try {
      return JSON.parse(localStorage.getItem(this.lsV1Key) ?? 'null');
    } catch {
      return null;
    }
  }

  /** 保存する。どちらか一方でも保存できれば成功 */
  async save(state) {
    const s = toStored({ ...state, updatedAt: new Date().toISOString() });
    const idb = await this._put('state', s);
    let ls = false;
    try {
      localStorage.setItem(this.lsKey, JSON.stringify(s));
      ls = true;
    } catch {}
    if (!idb && !ls) throw new Error('この端末に保存できませんでした。');
    const { owned, ...mem } = s;
    return { state: mem, idb, ls };
  }

  /** 復元・全解除の直前のデータを最大5件残す */
  async keepHistory(state, reason) {
    const list = (await this._get('history')) ?? [];
    list.unshift({ at: new Date().toISOString(), reason, state: toStored(state) });
    await this._put('history', list.slice(0, 5));
  }

  async history() {
    return (await this._get('history')) ?? [];
  }
}
