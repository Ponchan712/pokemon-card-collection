// ポケモンカードコレクション — データ・集計・保存・バックアップ
// 画面（app.js）から切り離し、Node.js でもテストできるようにしている（DOM に依存しない）。

export const APP_ID = 'pokemon-card-collection';
/** 保存形式の版。所持データは「カード管理ID → true」だけを持つので、カード一覧の並びや追加に影響されない */
export const FORMAT_VERSION = 1;
/** カード管理IDの形式：シリーズコード-カード番号（例 M5-001、M6a-176）。同じ番号が複数ある場合は末尾に -公式ID */
export const CARD_ID_RE = /^[A-Za-z0-9]+-[A-Za-z0-9]+(?:-\d+)?$/;
const MAX_BACKUP_BYTES = 5 * 1024 * 1024;

/**
 * 保存データ
 * owned[カード管理ID] = true … 所持（記録がなければ未所持）
 * カード一覧にないIDの所持情報も消さずに残す（集計対象外）。シリーズの入れ替えや更新で一時的に一覧から外れても失わない。
 */
export function emptyState() {
  return { app: APP_ID, version: FORMAT_VERSION, updatedAt: null, owned: {} };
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

export const isOwned = (state, id) => state.owned[id] === true;

/** 達成率（%）。小数点1桁で切り捨て。100%は全種類所持のときだけ */
export function rateOf(owned, total) {
  if (!total) return 0;
  return Math.floor((owned / total) * 1000) / 10;
}

export function seriesStats(state, series) {
  const total = series.cards.length;
  const owned = series.cards.filter((c) => isOwned(state, c.id)).length;
  return { owned, total, missing: total - owned, rate: rateOf(owned, total), complete: total > 0 && owned === total };
}

export function totals(catalog, state) {
  let owned = 0, total = 0;
  for (const s of catalog.series) {
    const st = seriesStats(state, s);
    owned += st.owned;
    total += st.total;
  }
  return { owned, total, missing: total - owned, rate: rateOf(owned, total), complete: total > 0 && owned === total };
}

/** 一覧にないIDの所持記録（集計対象外として保持しているもの） */
export function orphanIds(catalog, state) {
  return Object.keys(state.owned).filter((id) => state.owned[id] === true && !catalog.byId.has(id));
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
 * filter.own：'all' | 'owned' | 'missing'
 * filter.rarity：'' なら全レアリティ
 * filter.q：カード名・カード番号（数字だけなら番号の一致："12" → 012。"012/081" の形でも可）
 */
export function filterCards(cards, state, filter = {}) {
  const own = filter.own ?? 'all';
  const rarity = filter.rarity ?? '';
  const q = normalize(filter.q ?? '');
  const qNum = /^\d+$/.test(q) ? parseInt(q, 10) : null;
  return cards.filter((c) => {
    if (own === 'owned' && !isOwned(state, c.id)) return false;
    if (own === 'missing' && isOwned(state, c.id)) return false;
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

/** シリーズ内のレアリティ（表示順は rarityOrder に従う） */
export function raritiesOf(cards, rarityOrder = []) {
  const set = [...new Set(cards.map((c) => c.rarity))];
  const idx = (r) => { const i = rarityOrder.indexOf(r); return i < 0 ? 999 : i; };
  return set.sort((a, b) => idx(a) - idx(b) || a.localeCompare(b));
}

// ---------- 編集 ----------

export function toggleOwned(state, id) {
  const owned = { ...state.owned };
  if (owned[id] === true) delete owned[id];
  else owned[id] = true;
  return { ...state, owned };
}

/** 全チェック解除。series を渡すとそのシリーズだけ。一覧にないIDの記録は残す */
export function clearOwned(state, catalog, seriesCode = null) {
  const owned = { ...state.owned };
  for (const s of catalog.series) {
    if (seriesCode && s.code !== seriesCode) continue;
    for (const c of s.cards) delete owned[c.id];
  }
  return { ...state, owned };
}

// ---------- バックアップ ----------

export function exportBackup(state, catalog) {
  const t = totals(catalog, state);
  return JSON.stringify(
    {
      app: APP_ID,
      version: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      dataVersion: catalog.dataVersion ?? null,
      summary: { owned: t.owned, total: t.total, series: catalog.series.map((s) => ({ code: s.code, ...seriesStats(state, s) })) },
      owned: Object.keys(state.owned).filter((id) => state.owned[id] === true).sort(),
    },
    null,
    1,
  );
}

/**
 * バックアップファイルを検証する（この時点では保存データを変更しない）。
 * 失敗時は日本語メッセージの Error を投げる。
 * owned は配列（ID一覧）と オブジェクト（ID→true/false）のどちらも受け付ける。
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
  let ids;
  if (Array.isArray(raw.owned)) {
    ids = raw.owned;
  } else if (raw.owned && typeof raw.owned === 'object') {
    ids = [];
    for (const [k, v] of Object.entries(raw.owned)) {
      if (typeof v !== 'boolean') throw new Error('バックアップの中身が壊れています（所持フラグが true/false ではありません）。');
      if (v) ids.push(k);
    }
  } else {
    throw new Error('バックアップの中身が壊れています（所持データがありません）。');
  }
  const owned = {};
  for (const id of ids) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new Error(`バックアップの中身が壊れています（不正なカード管理ID：${String(id).slice(0, 30)}）。`);
    owned[id] = true;
  }
  const state = { ...emptyState(), owned };
  const known = Object.keys(owned).filter((id) => catalog.byId.has(id)).length;
  return {
    state,
    ownedCount: Object.keys(owned).length,
    knownCount: known,
    unknownCount: Object.keys(owned).length - known,
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : null,
  };
}

/** 保存データ（端末内）を最新形式にそろえる。読めないものは null */
export function upgradeState(raw) {
  if (!raw || raw.app !== APP_ID || !raw.owned || typeof raw.owned !== 'object' || Array.isArray(raw.owned)) return null;
  const owned = {};
  for (const [k, v] of Object.entries(raw.owned)) if (v === true && CARD_ID_RE.test(k)) owned[k] = true;
  return { ...emptyState(), updatedAt: raw.updatedAt ?? null, owned };
}

// ---------- 端末への保存（IndexedDB ＋ localStorage の二重保存） ----------

export class Store {
  constructor(name = 'pokemon_card_collection') {
    this.name = name;
    this.lsKey = name + '__state';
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

  /** IndexedDB と localStorage のうち新しい方を返す。何もなければ null */
  async load() {
    const fromIdb = await this._get('state');
    let fromLs = null;
    try {
      fromLs = JSON.parse(localStorage.getItem(this.lsKey) ?? 'null');
    } catch {}
    const cands = [fromIdb, fromLs].map(upgradeState).filter(Boolean);
    if (!cands.length) return null;
    cands.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    return cands[0];
  }

  /** 保存する。どちらか一方でも保存できれば成功 */
  async save(state) {
    const s = { ...state, updatedAt: new Date().toISOString() };
    const idb = await this._put('state', s);
    let ls = false;
    try {
      localStorage.setItem(this.lsKey, JSON.stringify(s));
      ls = true;
    } catch {}
    if (!idb && !ls) throw new Error('この端末に保存できませんでした。');
    return { state: s, idb, ls };
  }

  /** 復元・全解除の直前のデータを最大5件残す */
  async keepHistory(state, reason) {
    const list = (await this._get('history')) ?? [];
    list.unshift({ at: new Date().toISOString(), reason, state });
    await this._put('history', list.slice(0, 5));
  }

  async history() {
    return (await this._get('history')) ?? [];
  }
}
