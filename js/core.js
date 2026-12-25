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
 * prices[カード管理ID] = 利用者が確認した買取価格の記録（Ver.1.7.0。なくてもよい）
 * カード一覧にないIDの所持情報も消さずに残す（集計対象外）。シリーズの入れ替えや更新で一時的に一覧から外れても失わない。
 */
export function emptyState() {
  return { app: APP_ID, version: FORMAT_VERSION, updatedAt: null, counts: {}, prices: {}, session: null, history: [], collectionAdds: [], wants: {}, boxes: emptyBoxes(), psa10: emptyPsa() };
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

// ---------- 図鑑とコレクション（Ver.1.9.0） ----------
//
// cards.json には図鑑の全シリーズが入る。collection: false のシリーズは図鑑だけ（初期状態ではコレクションの対象外）。
// 利用者が図鑑から「コレクションに追加する」と、state.collectionAdds にシリーズコードが入り、コレクションの対象になる。
// コレクションの集計・所持・相場などは、すべてコレクションの対象シリーズだけで計算する（図鑑の追加で数が変わらない）

const SERIES_CODE_RE = /^[A-Za-z0-9]{1,12}$/;

/** シリーズコードの並び（M1L・M1S・M2・M2a・M3 … M6a・M7） */
export const compareSeriesCode = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' }) || String(a).localeCompare(String(b));

/** 図鑑のうち、コレクションの対象のシリーズだけの一覧（カードは図鑑と同じもの＝画像も共用） */
export function collectionCatalog(full, adds = []) {
  const set = new Set(adds ?? []);
  const series = full.series.filter((s) => s.collection !== false || set.has(s.code));
  const byId = new Map();
  for (const se of series) for (const c of se.cards) byId.set(c.id, c);
  return { ...full, series, byId, full };
}

/** コレクションに追加できるシリーズか（図鑑だけのシリーズで、まだ追加していない） */
export const canAddToCollection = (full, state, code) => !!full.series.find((s) => s.code === code && s.collection === false) && !(state.collectionAdds ?? []).includes(code);

/** 図鑑のシリーズをコレクションに追加する（二重に追加しない。所持枚数は変えない＝新しいカードは0枚） */
export function addSeriesToCollection(state, full, code) {
  if (!SERIES_CODE_RE.test(code ?? '') || !full.series.some((s) => s.code === code)) throw new Error('シリーズが見つかりません。');
  if (!canAddToCollection(full, state, code)) return state;
  return { ...state, collectionAdds: [...(state.collectionAdds ?? []), code].sort(compareSeriesCode) };
}

export function cleanCollectionAdds(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((c) => typeof c === 'string' && SERIES_CODE_RE.test(c)))].sort(compareSeriesCode);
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
  const added = !!filter.added; // 今回の登録で増やしたカードだけ（Ver.1.8.3）
  const want = !!filter.want; // ほしいカードだけ（Ver.1.9.2）
  const rarity = filter.rarity ?? '';
  const q = normalize(filter.q ?? '');
  const qNum = /^\d+$/.test(q) ? parseInt(q, 10) : null;
  return cards.filter((c) => {
    const n = countOf(state, c.id);
    if (own === 'owned' && n < 1) return false;
    if (own === 'missing' && n > 0) return false;
    if (own === 'dupes' && n < 2) return false;
    if (rarity && c.rarity !== rarity) return false;
    if (added && sessionDelta(state, c.id) <= 0) return false;
    if (want && !isWanted(state, c.id)) return false; // 所持枚数とは無関係（Ver.1.9.3）。「所持済み」と組み合わせると、所持済みのほしいカード
    if (filter.series && c.series !== filter.series) return false;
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

// ---------- 今回の登録（Ver.1.8.3） ----------
//
// session = { id, startedAt, updatedAt, base: { カード管理ID: 登録前の枚数 } }（登録作業中だけ。なければ null）
//  - 枚数を変えたカードは、その登録作業で最初に変えたときの枚数を base に残す。今回の増減＝現在の枚数 − base
//  - 最初に枚数を変えたときに自動で始まり、「今回の登録を終了する」で終わる（アプリを閉じる・日付が変わるだけでは終わらない）
// history = [{ id, startedAt, endedAt, items: [{ id, series, name, number, before, after, diff }], addedTypes, added, removed }]（新しい順）
//  - 終了したときの記録だけ。過去の分を推測で作らない。同じ登録作業（session.id）は1回しか記録しない

const HISTORY_MAX = 500;
const isIso = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
const newId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/** 今回の増減（登録作業がないとき・変えていないカードは 0） */
export function sessionDelta(state, id) {
  const base = state.session?.base;
  if (!base || !Object.prototype.hasOwnProperty.call(base, id)) return 0;
  return countOf(state, id) - base[id];
}

/** 枚数を変えたあとの状態に、今回の登録の記録をつける（変わったカードの登録前の枚数を残す。登録作業がなければ始める） */
export function withSession(prev, next, now = new Date().toISOString()) {
  const ids = new Set([...Object.keys(prev.counts ?? {}), ...Object.keys(next.counts ?? {})]);
  const changed = [...ids].filter((id) => countOf(prev, id) !== countOf(next, id));
  if (!changed.length) return next;
  const session = prev.session ? { ...prev.session, base: { ...prev.session.base } } : { id: newId(), startedAt: now, base: {} };
  for (const id of changed) if (!Object.prototype.hasOwnProperty.call(session.base, id)) session.base[id] = countOf(prev, id);
  session.updatedAt = now;
  return { ...next, session };
}

/** 今回の登録の集計（cards を渡すとその範囲だけ）：追加した種類・追加した枚数（増えた分だけ）・減らした枚数・変えた種類 */
export function sessionStats(state, cards = null) {
  const base = state.session?.base ?? {};
  const ids = cards ? cards.map((c) => c.id).filter((id) => Object.prototype.hasOwnProperty.call(base, id)) : Object.keys(base);
  let addedTypes = 0, added = 0, removed = 0, changedTypes = 0;
  for (const id of ids) {
    const d = countOf(state, id) - base[id];
    if (d > 0) { addedTypes++; added += d; }
    if (d < 0) removed -= d;
    if (d !== 0) changedTypes++;
  }
  return { active: !!state.session, addedTypes, added, removed, changedTypes, startedAt: state.session?.startedAt ?? null };
}

/** 今回の登録で枚数が変わったカードの一覧（シリーズ・番号の順） */
export function sessionItems(state, catalog) {
  const base = state.session?.base ?? {};
  const out = [];
  for (const [id, before] of Object.entries(base)) {
    const after = countOf(state, id);
    if (after === before) continue;
    const c = catalog.byId.get(id);
    out.push({ id, series: c?.series ?? id.split('-')[0], name: c?.name ?? '', number: c ? (c.numberLabel ?? `${c.number}/${c.numberTotal}`) : id.split('-').slice(1).join('-'), before, after, diff: after - before });
  }
  const order = new Map(catalog.series.flatMap((se, i) => se.cards.map((c, j) => [c.id, i * 100000 + j])));
  return out.sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9) || a.id.localeCompare(b.id));
}

/**
 * 今回の登録を終える：変更があれば履歴に1件足し、今回の増減の表示だけを消す（所持枚数は変えない）。
 * 変更がなければ履歴は作らない。同じ登録作業がすでに履歴にあれば足さない
 */
export function endSession(state, catalog, now = new Date().toISOString()) {
  if (!state.session) return { state, entry: null };
  const items = sessionItems(state, catalog);
  const history = state.history ?? [];
  let entry = null;
  if (items.length && !history.some((h) => h.id === state.session.id)) {
    entry = {
      id: state.session.id, startedAt: state.session.startedAt, endedAt: now, items,
      addedTypes: items.filter((x) => x.diff > 0).length,
      added: items.reduce((n, x) => n + Math.max(0, x.diff), 0),
      removed: items.reduce((n, x) => n + Math.max(0, -x.diff), 0),
    };
  }
  return { state: { ...state, session: null, history: entry ? [entry, ...history].slice(0, HISTORY_MAX) : history }, entry };
}

/** 履歴1件のシリーズ別集計 */
export function historySeries(entry) {
  const m = new Map();
  for (const x of entry.items) {
    const r = m.get(x.series) ?? { series: x.series, addedTypes: 0, added: 0, removed: 0, items: 0 };
    r.items++;
    if (x.diff > 0) { r.addedTypes++; r.added += x.diff; } else r.removed -= x.diff;
    m.set(x.series, r);
  }
  return [...m.values()];
}

const okCount = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_COUNT;

/** 保存データ・バックアップの登録作業を確かめる（不正なら null。所持枚数の記録は変えない） */
export function cleanSession(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !/^[\w-]{1,40}$/.test(raw.id) || !isIso(raw.startedAt)) return null;
  if (!raw.base || typeof raw.base !== 'object' || Array.isArray(raw.base)) return null;
  const base = {};
  for (const [id, n] of Object.entries(raw.base)) if (CARD_ID_RE.test(id) && okCount(n)) base[id] = n;
  return { id: raw.id, startedAt: raw.startedAt, updatedAt: isIso(raw.updatedAt) ? raw.updatedAt : raw.startedAt, base };
}

/** 履歴を確かめる（形の正しいものだけ残す。同じ id は1件だけ） */
export function cleanHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const h of raw) {
    if (!h || typeof h !== 'object' || typeof h.id !== 'string' || !/^[\w-]{1,40}$/.test(h.id) || seen.has(h.id)) continue;
    if (!isIso(h.startedAt) || !isIso(h.endedAt) || !Array.isArray(h.items)) continue;
    const items = [];
    for (const x of h.items) {
      if (!x || !CARD_ID_RE.test(x.id ?? '') || !okCount(x.before) || !okCount(x.after) || x.before === x.after) continue;
      items.push({ id: x.id, series: String(x.series ?? x.id.split('-')[0]).slice(0, 20), name: String(x.name ?? '').slice(0, 80), number: String(x.number ?? '').slice(0, 30), before: x.before, after: x.after, diff: x.after - x.before });
    }
    if (!items.length) continue;
    seen.add(h.id);
    out.push({ id: h.id, startedAt: h.startedAt, endedAt: h.endedAt, items,
      addedTypes: items.filter((x) => x.diff > 0).length, added: items.reduce((n, x) => n + Math.max(0, x.diff), 0), removed: items.reduce((n, x) => n + Math.max(0, -x.diff), 0) });
  }
  return out.sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, HISTORY_MAX);
}

// ---------- ほしいカード（Ver.1.9.2・Ver.1.9.3 で所持枚数と独立） ----------
//
// wants = { カード管理ID: 登録日時（ISO） }。コレクションと図鑑で同じIDを使うので、どちらから付けても同じ記録。
//  - 所持枚数とは完全に独立（所持済みのカードにも付けられる。枚数を変えても星は変わらない）。
//    星は利用者が明示的に操作したときだけ付く・外れる
//  - 所持枚数・参考資産額・コンプリート率には影響しない

/** ほしいカードに登録しているか */
export const isWanted = (state, id) => typeof state.wants?.[id] === 'string';

/** ほしいカードの記録を確かめる（{ID: 日時} または [{id, at}]。不正なID・日時は捨てる。同じIDは最初の1件だけ） */
export function cleanWants(raw, catalog = null) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const list = Array.isArray(raw) ? raw.map((x) => [x?.id, x?.at]) : Object.entries(raw);
  for (const [id, at] of list) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id) || !isIso(at) || Object.prototype.hasOwnProperty.call(out, id)) continue;
    if (catalog && !catalog.byId.has(id)) continue;
    out[id] = new Date(at).toISOString();
  }
  return out;
}

/** 星を付ける・外す（利用者の操作だけ）。付け直しても最初の登録日時のまま */
export function setWant(state, id, on, now = new Date().toISOString()) {
  if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new Error('カード管理IDが正しくありません。');
  const wants = { ...(state.wants ?? {}) };
  if (on) { if (!isWanted(state, id)) wants[id] = now; } else delete wants[id];
  return { ...state, wants };
}

/** 所持枚数の変更をまとめて反映する（今回の登録の増減。ほしいカードは変えない） */
export const applyCounts = (prev, next, now = new Date().toISOString()) => withSession(prev, next, now);

/** ほしいカードのカード（図鑑の並び＝シリーズ順・番号順。所持済みも含む）。図鑑にないIDは数えない（同じカードを二重に数えない） */
export function wantCards(state, full) {
  return allCards(full).filter((c) => isWanted(state, c.id));
}

/**
 * ほしいカードの集計：種類数・買取相場の合計（1種類につき1枚分。価格未取得は0円にせず合計から外す）・価格取得済み・未取得の数
 */
export function wantStats(state, feed, cards) {
  let types = 0, priced = 0, sum = 0;
  for (const c of cards) {
    if (!isWanted(state, c.id)) continue; // 所持枚数に関係なく1種類1枚分
    types++;
    const pi = priceInfo(state, feed, c.id);
    if (pi) { priced++; sum += pi.p; }
  }
  return { types, priced, unpriced: types - priced, sum };
}

/**
 * ほしいカードの並べ替え。cards はシリーズ順・番号順に並んだもの。
 * 'series'：シリーズ順（シリーズの中は番号順）／'number'：カード番号順／'high'・'low'：買取価格順（未取得は最後）／'new'・'old'：登録日時順
 */
export function sortWants(cards, state, feed, mode = 'series') {
  const list = cards.map((c, i) => ({ c, i }));
  if (mode === 'number') list.sort((a, b) => compareNumber(a.c.number, b.c.number) || a.i - b.i);
  else if (mode === 'high' || mode === 'low') return sortCards(cards, state, feed, mode);
  else if (mode === 'new' || mode === 'old') {
    const sign = mode === 'new' ? -1 : 1;
    list.sort((a, b) => sign * String(state.wants?.[a.c.id] ?? '').localeCompare(String(state.wants?.[b.c.id] ?? '')) || a.i - b.i);
  }
  return list.map((x) => x.c);
}

// ---------- BOXコレクション（Ver.2.0.0） ----------
//
// state.boxes = { counts: { 商品ID: 所持箱数 }, prices: { 商品ID: [買取価格の記録] }, session: 今回の登録, history: BOX登録履歴 }
//  - シュリンク付き未開封BOXだけを管理する（開封済み・購入価格などは持たない）
//  - 商品ID（BOX-M7 など）はカードの管理IDと別。保存場所も state.boxes に分ける（カードの集計・履歴と混ざらない）
//  - 中身の形はカードと同じ（counts・prices・session・history）なので、集計・登録履歴・価格の処理をカードと共用する

export const BOX_ID_RE = /^BOX-[A-Za-z0-9]+(?:-\d+)?$/;
export const emptyBoxes = () => ({ counts: {}, prices: {}, session: null, history: [] });
/** BOX写真の正規の置き場所（Ver.2.0.4）：全商品に決める。画像集の中のBOX写真はこの場所だけを受け付ける */
export const boxImagePath = (id) => (BOX_ID_RE.test(String(id ?? '')) ? `images/boxes/${id}.jpg` : null);
/** 画像の中身（先頭のバイト）から形式を判定する。JPEG・PNG・WebP 以外は null */
export function sniffImageType(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/**
 * boxes.json を画面で使う形に整える：発売日の新しい順（同じ日は公式の掲載順、発売日不明は最後）。
 * カードと同じ処理を使えるよう、世代を series、商品コードを番号として持たせる
 */
export function prepareBoxes(raw) {
  if (!raw || !Array.isArray(raw.boxes) || !Array.isArray(raw.eras)) throw new Error('BOXデータの形式が正しくありません。');
  const ids = new Set();
  const boxes = raw.boxes.map((b, i) => {
    if (!BOX_ID_RE.test(b.id ?? '') || !b.name || !b.era) throw new Error(`BOX「${b.id ?? '?'}」のデータが壊れています。`);
    if (ids.has(b.id)) throw new Error(`BOXの商品ID「${b.id}」が重複しています。`);
    ids.add(b.id);
    return { ...b, series: b.era, number: b.code ?? '', numberLabel: b.code ?? '商品コード不明', officialOrder: b.officialOrder ?? i };
  }).sort(compareBoxNew);
  const series = raw.eras.map((e) => ({ code: e.code, name: e.name, cards: boxes.filter((b) => b.era === e.code) })).filter((s) => s.cards.length);
  return { ...raw, boxes, series, byId: new Map(boxes.map((b) => [b.id, b])) };
}

/** 発売日の新しい順（同じ発売日は公式の掲載順、発売日不明は最後） */
export function compareBoxNew(a, b) {
  if (!a.releaseDate || !b.releaseDate) return (!a.releaseDate) - (!b.releaseDate) || a.officialOrder - b.officialOrder;
  return b.releaseDate.localeCompare(a.releaseDate) || a.officialOrder - b.officialOrder;
}

/** 保存データ・バックアップの BOX 管理データを確かめる（不正な値は捨てる） */
export function cleanBoxes(raw) {
  const out = emptyBoxes();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (raw.counts && typeof raw.counts === 'object' && !Array.isArray(raw.counts)) {
    for (const [id, n] of Object.entries(raw.counts)) if (BOX_ID_RE.test(id) && Number.isInteger(n) && n > 0 && n <= MAX_COUNT) out.counts[id] = n;
  }
  out.prices = Object.fromEntries(Object.entries(cleanPrices(raw.prices)).filter(([id]) => BOX_ID_RE.test(id)));
  const s = cleanSession(raw.session);
  if (s) out.session = { ...s, base: Object.fromEntries(Object.entries(s.base).filter(([id]) => BOX_ID_RE.test(id))) };
  out.history = cleanHistory(raw.history).map((h) => ({ ...h, items: h.items.filter((x) => BOX_ID_RE.test(x.id)) })).filter((h) => h.items.length);
  return out;
}

const hasBoxData = (b) => !!b && (Object.keys(b.counts ?? {}).length || Object.keys(b.prices ?? {}).length || (b.history ?? []).length || !!b.session);

/** BOX の絞り込み：own（all｜owned｜missing）・era（世代）・q（商品名・商品コード） */
export function filterBoxes(list, boxes, f = {}) {
  const q = normalize(f.q ?? '');
  return list.filter((b) => {
    const n = countOf(boxes, b.id);
    if (f.own === 'owned' && n < 1) return false;
    if (f.own === 'missing' && n > 0) return false;
    if (f.era && b.era !== f.era) return false;
    if (q && !normalize(`${b.name} ${b.code ?? ''}`).includes(q)) return false;
    return true;
  });
}

/**
 * BOX の並べ替え（list は発売日の新しい順）。
 * new：発売日が新しい順／old：古い順（不明は最後）／high・low：買取相場順（未取得は最後）／count：所持箱数が多い順／value：評価額が高い順（価格未取得は最後）
 */
export function sortBoxes(list, boxes, feed, mode = 'new') {
  const at = list.map((b, i) => ({ b, i }));
  if (mode === 'old') return at.sort((x, y) => (!x.b.releaseDate) - (!y.b.releaseDate) || (x.b.releaseDate ?? '').localeCompare(y.b.releaseDate ?? '') || x.b.officialOrder - y.b.officialOrder).map((x) => x.b);
  if (mode === 'high' || mode === 'low') return sortCards(list, boxes, feed, mode);
  if (mode === 'count') return at.sort((x, y) => countOf(boxes, y.b.id) - countOf(boxes, x.b.id) || x.i - y.i).map((x) => x.b);
  if (mode === 'value') {
    const v = (b) => { const p = priceInfo(boxes, feed, b.id); return p ? countOf(boxes, b.id) * p.p : null; };
    return at.map((x) => ({ ...x, v: v(x.b) })).sort((x, y) => (x.v === null) - (y.v === null) || (y.v ?? 0) - (x.v ?? 0) || x.i - y.i).map((x) => x.b);
  }
  return list;
}

/**
 * BOX の集計：所持BOX種類数（1箱以上）・総所持BOX数・参考資産額（所持箱数×買取相場。価格未取得の所持BOXは0円にせず別に数える）
 */
export function boxStats(boxes, feed, list) {
  const st = statsOf(boxes, list);
  const v = valueStats(boxes, feed, list);
  return { owned: st.owned, copies: st.copies, total: list.length, value: v.total, pricedTypes: v.ownedPriced, pricedCopies: list.reduce((n, b) => n + (priceInfo(boxes, feed, b.id) ? countOf(boxes, b.id) : 0), 0), unpricedTypes: v.unpricedTypes, unpricedCopies: v.unpricedCopies, partial: v.partial, priced: v.priced };
}

/** カード・BOX（・PSA10）の総参考資産額（それぞれ価格を取得できたものだけ。未取得があれば partial） */
export function totalAssets(card, box, psa = null) {
  const pv = psa ? psa.value : 0;
  return { card: card.total, box: box.value, psa: pv, total: card.total + box.value + pv, cardPartial: card.partial, boxPartial: box.partial, psaPartial: !!psa?.partial, partial: card.partial || box.partial || !!psa?.partial, any: card.ownedPriced > 0 || box.pricedTypes > 0 || (psa?.pricedTypes ?? 0) > 0 };
}

// ---------- PSA10コレクション（Ver.2.1.0） ----------
//
// state.psa10 = { counts: { PSA10カードID: 所持枚数 }, prices: { ID: [手動の買取価格] }, wants: { ID: 登録日時 }, session, history }
//  - 通常カードとは別の管理（同じカードの通常版と PSA10 は別の枚数・別の価格・別のほしいカード）
//  - カードID は P10-00001 の形（data/psa10.json）。通常カードと同じ絵柄なら baseId と画像を共用する
//  - 中身の形はカード・BOX と同じなので、集計・登録履歴・価格の処理を共用する
//  - 価格データ（feed）は通常カードと別のファイル（data/psa10-prices.enc）。取得元はタシカネ（1店舗の買取価格。市場平均ではない）
//    記録の k：'g'＝最低保証額と同じ価格、'b'＝強化買取（上乗せ中）。どちらもなければ通常の買取価格

export const PSA_ID_RE = /^P10-\d{5}$/;
export const emptyPsa = () => ({ counts: {}, prices: {}, wants: {}, session: null, history: [] });
export const psaImagePath = (id) => (PSA_ID_RE.test(String(id ?? '')) ? `images/psa10/${id}.jpg` : null);
/** 通常版参考画像（承認④）：加工違いのカードに、通常版の画像を参考として表示する置き場所。正式な画像（上）があればそちらを優先 */
export const psaRefPath = (id) => (PSA_ID_RE.test(String(id ?? '')) ? `images/psa10/${id}-ref.jpg` : null);

/** psa10.json を画面で使う形に整える（シリーズ＝時代ごとにまとめる。カードの処理と共用できるよう series・numberLabel を持たせる） */
export function preparePsa(raw) {
  if (!raw || raw.kind !== 'psa10' || !Array.isArray(raw.cards) || !Array.isArray(raw.eras)) throw new Error('PSA10データの形式が正しくありません。');
  const ids = new Set();
  const cards = raw.cards.map((c, i) => {
    if (!PSA_ID_RE.test(c.id ?? '') || !c.name || !c.era) throw new Error(`PSA10カード「${String(c.id ?? '?').slice(0, 20)}」のデータが壊れています。`);
    if (ids.has(c.id)) throw new Error(`PSA10のカードID「${c.id}」が重複しています。`);
    ids.add(c.id);
    return { ...c, series: c.era, numberLabel: c.numberLabel ?? c.number ?? '', order: i };
  });
  const series = raw.eras.map((e) => ({ code: e.code, name: e.name, cards: cards.filter((c) => c.era === e.code) })).filter((s) => s.cards.length);
  return { ...raw, cards, series, byId: new Map(cards.map((c) => [c.id, c])) };
}

const okPsaId = (id) => PSA_ID_RE.test(id);
/** 保存データ・バックアップの PSA10 管理データを確かめる（不正な値は捨てる。通常カードの ID は入れない） */
export function cleanPsa(raw) {
  const out = emptyPsa();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  if (raw.counts && typeof raw.counts === 'object' && !Array.isArray(raw.counts)) {
    for (const [id, n] of Object.entries(raw.counts)) if (okPsaId(id) && Number.isInteger(n) && n > 0 && n <= MAX_COUNT) out.counts[id] = n;
  }
  out.prices = Object.fromEntries(Object.entries(cleanPrices(raw.prices)).filter(([id]) => okPsaId(id)));
  out.wants = Object.fromEntries(Object.entries(cleanWants(raw.wants)).filter(([id]) => okPsaId(id)));
  const s = cleanSession(raw.session);
  if (s) out.session = { ...s, base: Object.fromEntries(Object.entries(s.base).filter(([id]) => okPsaId(id))) };
  out.history = cleanHistory(raw.history).map((h) => ({ ...h, items: h.items.filter((x) => okPsaId(x.id)) })).filter((h) => h.items.length);
  return out;
}

export const hasPsaData = (p) => !!p && (Object.keys(p.counts ?? {}).length || Object.keys(p.prices ?? {}).length || Object.keys(p.wants ?? {}).length || (p.history ?? []).length || !!p.session);

/**
 * PSA10 の価格データを確かめる（parseFeed と同じ決まり＋ grade: 'PSA10'）。
 * 通常カードの相場データを PSA10 として読まない（逆も：通常カードの parseFeed は PSA10 の ID を一覧にないので使わない）
 */
export function parsePsaFeed(raw, psaCatalog) {
  if (!raw || typeof raw !== 'object' || raw.grade !== 'PSA10') throw new Error('PSA10の価格データではありません。');
  const f = parseFeed(raw, psaCatalog);
  // 価格の種類（最低保証額と同じ・強化買取）は parseFeed で落ちるので、元の記録から付け直す
  for (const [id, list] of Object.entries(f.cards)) {
    const src = [...raw.cards[id]].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    f.cards[id] = list.map((r, i) => (typeof src[i]?.k === 'string' && /^g?b?$/.test(src[i].k) && src[i].k ? { ...r, k: src[i].k } : r));
  }
  return { ...f, grade: 'PSA10', sourceUpdated: typeof raw.sourceUpdated === 'string' ? raw.sourceUpdated.slice(0, 40) : null, disabled: raw.disabled === true, disabledReason: typeof raw.disabledReason === 'string' ? raw.disabledReason.slice(0, 200) : null };
}

/** 価格帯（絞り込み）：[値, 表示, 下限, 上限(未満)] */
export const PSA_BANDS = [['lt5k', '5千円未満', 0, 5000], ['5k', '5千〜1万円', 5000, 10000], ['10k', '1万〜5万円', 10000, 50000], ['50k', '5万〜10万円', 50000, 100000], ['100k', '10万〜100万円', 100000, 1000000], ['1m', '100万円以上', 1000000, Infinity], ['none', '価格未取得', null, null]];

/**
 * PSA10 の絞り込み：own（all｜owned｜missing｜wanted）・era（シリーズ）・rarity・kind（種類）・band（価格帯）・q（名前・番号・商品名）
 */
export function filterPsa(list, psa, feed, f = {}) {
  const q = normalize(f.q ?? '');
  const band = PSA_BANDS.find((b) => b[0] === f.band);
  return list.filter((c) => {
    const n = countOf(psa, c.id);
    if (f.own === 'owned' && n < 1) return false;
    if (f.own === 'missing' && n > 0) return false;
    if (f.own === 'wanted' && !isWanted(psa, c.id)) return false;
    if (f.era && c.era !== f.era) return false;
    if (f.rarity && c.rarity !== f.rarity) return false;
    if (f.kind && c.kind !== f.kind) return false;
    if (band) {
      const p = priceInfo(psa, feed, c.id)?.p ?? null;
      if (band[0] === 'none') { if (p !== null) return false; } else if (p === null || p < band[2] || p >= band[3]) return false;
    }
    if (q && !normalize(`${c.title ?? c.name} ${c.numberLabel ?? ''} ${c.product ?? ''} ${c.variant ?? ''}`).includes(q)) return false;
    return true;
  });
}

/**
 * PSA10 の並べ替え（list はシリーズ順）。
 * series：シリーズ順／high・low：買取価格順（未取得は最後）／up・down：前回比（円）が大きい上昇・下落順（比較できないものは最後）／
 * change：変動の大きい順（率の絶対値）／count：所持枚数が多い順／value：評価額が高い順／new：ほしいカードの登録が新しい順
 */
export function sortPsa(list, psa, feed, mode = 'series') {
  if (mode === 'high' || mode === 'low') return sortCards(list, psa, feed, mode);
  const at = list.map((c, i) => ({ c, i }));
  const last = (fn, desc = true) => at.map((x) => ({ ...x, v: fn(x.c) })).sort((x, y) => (x.v === null) - (y.v === null) || (desc ? (y.v ?? 0) - (x.v ?? 0) : (x.v ?? 0) - (y.v ?? 0)) || x.i - y.i).map((x) => x.c);
  if (mode === 'up') return last((c) => { const d = priceInfo(psa, feed, c.id)?.diff; return d === null || d === undefined ? null : d; });
  if (mode === 'down') return last((c) => { const d = priceInfo(psa, feed, c.id)?.diff; return d === null || d === undefined ? null : d; }, false);
  if (mode === 'change') return last((c) => { const p = priceInfo(psa, feed, c.id)?.pctChange; return p === null || p === undefined ? null : Math.abs(p); });
  if (mode === 'count') return at.sort((x, y) => countOf(psa, y.c.id) - countOf(psa, x.c.id) || x.i - y.i).map((x) => x.c);
  if (mode === 'value') return last((c) => { const p = priceInfo(psa, feed, c.id); const n = countOf(psa, c.id); return p && n ? n * p.p : null; });
  if (mode === 'new') return last((c) => (psa.wants?.[c.id] ? Date.parse(psa.wants[c.id]) : null));
  return list;
}

/** PSA10 の集計：所持種類・総所持枚数・参考資産額（価格未取得の所持カードは0円にせず別に数える）・価格取得数 */
export function psaStats(psa, feed, list) {
  const st = statsOf(psa, list);
  const v = valueStats(psa, feed, list);
  return { owned: st.owned, copies: st.copies, total: list.length, value: v.total, pricedTypes: v.ownedPriced, unpricedTypes: v.unpricedTypes, unpricedCopies: v.unpricedCopies, partial: v.partial, priced: v.priced, coverage: v.coverage, wanted: list.filter((c) => isWanted(psa, c.id)).length };
}

// ---------- 買取相場（Ver.1.7.0） ----------
//
// 価格の記録：{ p: 円（0以上の整数。0円は「買取0円」で、未取得とは別）, at: 確認・取得日時（ISO）, src: 取得元 }
//  - 端末の記録：state.prices[カード管理ID] = [記録…]（利用者が自分で確認した買取価格）
//  - 公開の相場データ：feed = { source, basis: '買取', fetchedAt, cards: { カード管理ID: [{ p, at }] } }
//    （許諾のある取得元からの取得データ。アプリ本体とは別ファイル data/prices.json）
// 推測で価格を作らない：記録のないカードは「相場未取得」（null）

export const PRICE_MAX = 99999999;
const SRC_MAX = 40;

/** 価格の入力を確かめる。0〜PRICE_MAX の整数（円）。「¥1,800」「１８００円」も可。それ以外は null */
export function parsePrice(text) {
  const s = String(text ?? '').normalize('NFKC').trim().replace(/^[¥￥]\s*/, '').replace(/\s*円$/, '');
  if (!/^\d{1,3}(,\d{3})+$|^\d{1,8}$/.test(s)) return null;
  const n = parseInt(s.replace(/,/g, ''), 10);
  return n <= PRICE_MAX ? n : null;
}

/** 価格の記録1件を確かめる（不正なら null） */
export function cleanPriceRecord(r, src = undefined) {
  if (!r || typeof r !== 'object') return null;
  const s = src ?? r.src;
  if (!Number.isInteger(r.p) || r.p < 0 || r.p > PRICE_MAX) return null;
  if (typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return null;
  if (typeof s !== 'string' || !s.trim() || s.length > SRC_MAX) return null;
  return { p: r.p, at: new Date(r.at).toISOString(), src: s.trim() };
}

/** 端末の価格記録を整える（不正な記録は捨てる・日時順） */
export function cleanPrices(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, list] of Object.entries(raw)) {
    if (!CARD_ID_RE.test(id) || !Array.isArray(list)) continue;
    const ok = list.map((r) => cleanPriceRecord(r)).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
    if (ok.length) out[id] = ok;
  }
  return out;
}

/** 価格を記録する（不正な値は Error） */
export function addPrice(state, id, rec) {
  if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new Error('カード管理IDが正しくありません。');
  const r = cleanPriceRecord(rec);
  if (!r) throw new Error(`価格は 0〜${PRICE_MAX.toLocaleString('ja-JP')} 円の整数、取得元は${SRC_MAX}文字以内で入力してください。`);
  const prices = { ...(state.prices ?? {}) };
  prices[id] = [...(prices[id] ?? []), r].sort((a, b) => a.at.localeCompare(b.at));
  return { ...state, prices };
}

/** 端末の価格記録を1件消す（at と src が一致するもの） */
export function removePrice(state, id, at, src) {
  const prices = { ...(state.prices ?? {}) };
  const list = (prices[id] ?? []).filter((r) => !(r.at === at && r.src === src));
  if (list.length) prices[id] = list;
  else delete prices[id];
  return { ...state, prices };
}

/**
 * 公開の相場データを確かめる。形が正しくなければ Error（壊れたデータで前回の価格を上書きしない）。
 * basis は '買取' だけを受け付ける（販売価格・出品価格・取引価格を買取価格として扱わない）
 */
export function parseFeed(raw, catalog) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('相場データの形式が正しくありません。');
  if (raw.app !== APP_ID) throw new Error('このアプリの相場データではありません。');
  if (raw.basis !== '買取') throw new Error('買取価格の相場データではありません。');
  if (typeof raw.source !== 'string' || !raw.source.trim() || raw.source.length > SRC_MAX) throw new Error('相場データの取得元が分かりません。');
  if (typeof raw.fetchedAt !== 'string' || Number.isNaN(Date.parse(raw.fetchedAt))) throw new Error('相場データの取得日時が分かりません。');
  if (!raw.cards || typeof raw.cards !== 'object' || Array.isArray(raw.cards)) throw new Error('相場データの中身がありません。');
  const cards = {};
  for (const [id, list] of Object.entries(raw.cards)) {
    if (!catalog.byId.has(id)) continue; // カード一覧にないIDの価格は使わない（別のカードに流用しない）
    if (!Array.isArray(list)) throw new Error(`相場データが壊れています（${id.slice(0, 20)}）。`);
    const ok = list.map((r) => cleanPriceRecord(r, raw.source)).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
    if (ok.length !== list.length) throw new Error(`相場データが壊れています（${id.slice(0, 20)} の価格）。`);
    if (ok.length) cards[id] = ok;
  }
  return { app: APP_ID, source: raw.source.trim(), basis: '買取', url: typeof raw.url === 'string' ? raw.url : null, fetchedAt: new Date(raw.fetchedAt).toISOString(), checkedAt: typeof raw.checkedAt === 'string' && !Number.isNaN(Date.parse(raw.checkedAt)) ? new Date(raw.checkedAt).toISOString() : null, cards };
}

// ---------- 相場データの暗号化（Ver.1.7.2） ----------
// 相場データは取得元の許可なく公開しないため、圧縮（gzip）してから AES-256-GCM で暗号化したものだけを置く。
// 鍵は合言葉（24文字）から PBKDF2-SHA256 で作る。合言葉はアプリのコードにも公開リポジトリにも入れない
// （GitHub の Secrets と、利用者の端末の中だけ）。ブラウザ（Web Crypto）と Node.js の両方で動く。

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 見間違えやすい I・O・0・1 を除いた32文字（1文字5ビット）
const KDF_ITER = 150000;
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode(...u8.subarray(i, i + 32768)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** 合言葉の入力をそろえる（全角・小文字・空白・ハイフンの違いを無視）。形が違えば null */
export function normalizePassphrase(text) {
  const s = String(text ?? '').normalize('NFKC').toUpperCase().replace(/[\s\-‐－ー_]/g, '');
  return s.length === 24 && [...s].every((ch) => KEY_ALPHABET.includes(ch)) ? s : null;
}

/** 新しい合言葉（24文字＝120ビット。4文字ずつハイフン区切り） */
export function generatePassphrase() {
  const r = crypto.getRandomValues(new Uint8Array(24));
  return [...r].map((x) => KEY_ALPHABET[x % 32]).join('').match(/.{4}/g).join('-');
}

async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: KDF_ITER }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function gzip(bytes, mode) {
  const stream = new Blob([bytes]).stream().pipeThrough(mode === 'in' ? new CompressionStream('gzip') : new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** 相場データを暗号化する（合言葉の形が正しくなければ Error） */
export async function encryptFeed(feed, passphrase) {
  const pass = normalizePassphrase(passphrase);
  if (!pass) throw new Error('合言葉の形が正しくありません。');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await gzip(new TextEncoder().encode(JSON.stringify(feed)), 'in')));
  return { app: APP_ID, kind: 'prices-enc', v: 1, kdf: { name: 'PBKDF2', hash: 'SHA-256', iter: KDF_ITER }, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

/** 暗号化された相場データを復号する。合言葉が違う・壊れているときは Error（中身は返さない） */
export async function decryptFeed(env, passphrase) {
  if (!env || env.app !== APP_ID || env.kind !== 'prices-enc' || env.v !== 1) throw new Error('暗号化された相場データの形式が正しくありません。');
  const pass = normalizePassphrase(passphrase);
  if (!pass) throw new Error('合言葉の形が正しくありません（24文字）。');
  let plain;
  try {
    const key = await deriveKey(pass, unb64(env.salt));
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(env.iv) }, key, unb64(env.data)));
  } catch {
    throw new Error('合言葉が違うか、相場データが壊れています。');
  }
  return JSON.parse(new TextDecoder().decode(await gzip(plain, 'out')));
}

/** カードの価格履歴（端末の記録＋公開の相場データ。日時順） */
export function priceHistory(state, feed, id) {
  return [...(state.prices?.[id] ?? []), ...(feed?.cards?.[id] ?? [])].sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * カードの最新の買取価格と、同じ取得元の前回価格との比較。
 * 記録がなければ null（「相場未取得」。0円とは別）
 * diff：上昇はプラス・下落はマイナス・同じは0、前回がなければ null（比較対象なし）
 */
export function priceInfo(state, feed, id) {
  const hist = priceHistory(state, feed, id);
  if (!hist.length) return null;
  const latest = hist[hist.length - 1];
  const same = hist.filter((r) => r.src === latest.src);
  const prev = same.length > 1 ? same[same.length - 2] : null;
  const diff = prev ? latest.p - prev.p : null;
  const pctChange = prev && prev.p > 0 ? Math.round((diff / prev.p) * 1000) / 10 : null;
  return { ...latest, prev, diff, pctChange, count: hist.length };
}

/**
 * 参考評価額（買取価格ベース）。価格未取得のカードは0円として数えず、別に数を出す。
 * total：各カードの所持枚数×買取価格の合計／collection：所持カード1枚分ずつの合計／dupes：2枚目以降×買取価格の合計
 */
export function valueStats(state, feed, cards) {
  let total = 0, collection = 0, dupes = 0, priced = 0, ownedPriced = 0, unpricedTypes = 0, unpricedCopies = 0;
  for (const c of cards) {
    const n = countOf(state, c.id);
    const pi = priceInfo(state, feed, c.id);
    if (pi) priced++;
    if (n < 1) continue;
    if (pi) {
      ownedPriced++;
      total += n * pi.p;
      collection += pi.p;
      dupes += (n - 1) * pi.p;
    } else {
      unpricedTypes++;
      unpricedCopies += n;
    }
  }
  return { total, collection, dupes, priced, cards: cards.length, coverage: rateOf(priced, cards.length), ownedPriced, unpricedTypes, unpricedCopies, partial: unpricedTypes > 0 };
}

/**
 * 並べ替え。'number'：カード番号順（元の並び）／'high'：買取価格が高い順／'low'：安い順。
 * 価格未取得のカードはどちらの価格順でも末尾（元の並びのまま）
 */
export function sortCards(cards, state, feed, mode = 'number') {
  if (mode !== 'high' && mode !== 'low') return cards;
  const withP = cards.map((c, i) => ({ c, i, p: priceInfo(state, feed, c.id)?.p ?? null }));
  const sign = mode === 'high' ? -1 : 1;
  return withP.sort((a, b) => {
    if (a.p === null || b.p === null) return (a.p === null) - (b.p === null) || a.i - b.i;
    return sign * (a.p - b.p) || a.i - b.i;
  }).map((x) => x.c);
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
      ...(Object.keys(state.prices ?? {}).length ? { prices: state.prices } : {}),
      // 今回の登録（途中の状態）とカード登録履歴（Ver.1.8.3）
      ...(state.session ? { session: state.session } : {}),
      ...((state.history ?? []).length ? { history: state.history } : {}),
      // 図鑑からコレクションに追加したシリーズ（Ver.1.9.0）
      ...((state.collectionAdds ?? []).length ? { collectionAdds: state.collectionAdds } : {}),
      // ほしいカード（Ver.1.9.2）：カード管理ID → 登録日時
      ...(Object.keys(state.wants ?? {}).length ? { wants: state.wants } : {}),
      // BOXコレクション（Ver.2.0.0）：所持箱数・手動の買取価格・今回の登録・BOX登録履歴
      ...(hasBoxData(state.boxes) ? { boxes: state.boxes } : {}),
      // PSA10コレクション（Ver.2.1.0）：所持枚数・手動の買取価格・ほしいカード・今回の登録・PSA10登録履歴
      ...(hasPsaData(state.psa10) ? { psa10: state.psa10 } : {}),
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
  // 買取価格の記録（Ver.1.7.0 から。なければ null＝端末の記録をそのまま残す）。1件でも不正なら全体を読み込まない
  let prices = null;
  if (raw.prices !== undefined) {
    if (!raw.prices || typeof raw.prices !== 'object' || Array.isArray(raw.prices)) throw new Error('バックアップの中身が壊れています（買取価格の記録）。');
    prices = cleanPrices(raw.prices);
    const n = (o) => Object.values(o).reduce((a, l) => a + (Array.isArray(l) ? l.length : 0), 0);
    if (n(prices) !== n(raw.prices) || Object.keys(prices).length !== Object.keys(raw.prices).length) throw new Error('バックアップの中身が壊れています（買取価格の記録に正しくない値があります）。');
  }
  // 登録履歴・登録途中の状態（Ver.1.8.3 から。旧形式のバックアップにはない → history は null＝端末の履歴を残す）
  let history = null, session = null;
  if (raw.history !== undefined) {
    if (!Array.isArray(raw.history)) throw new Error('バックアップの中身が壊れています（カード登録履歴）。');
    history = cleanHistory(raw.history);
  }
  if (raw.session !== undefined && raw.session !== null) session = cleanSession(raw.session);
  // コレクションに追加したシリーズ（Ver.1.9.0 から。なければ null＝この端末の設定を残す）
  let collectionAdds = null;
  if (raw.collectionAdds !== undefined) {
    if (!Array.isArray(raw.collectionAdds)) throw new Error('バックアップの中身が壊れています（コレクションに追加したシリーズ）。');
    collectionAdds = cleanCollectionAdds(raw.collectionAdds);
  }
  // ほしいカード（Ver.1.9.2 から。なければ null＝この端末の星を残す）。図鑑にないID・不正な日時・重複は読み込まない
  let wants = null, wantsSkipped = 0;
  if (raw.wants !== undefined) {
    if (!raw.wants || typeof raw.wants !== 'object') throw new Error('バックアップの中身が壊れています（ほしいカード）。');
    wants = cleanWants(raw.wants, catalog);
    wantsSkipped = (Array.isArray(raw.wants) ? raw.wants.length : Object.keys(raw.wants).length) - Object.keys(wants).length;
  }
  // BOXコレクション（Ver.2.0.0 から。なければ null＝この端末の BOX データを残す）
  let boxes = null;
  if (raw.boxes !== undefined) {
    if (!raw.boxes || typeof raw.boxes !== 'object' || Array.isArray(raw.boxes)) throw new Error('バックアップの中身が壊れています（BOXコレクション）。');
    boxes = cleanBoxes(raw.boxes);
  }
  // PSA10コレクション（Ver.2.1.0 から。なければ null＝この端末の PSA10 データを残す）
  let psa10 = null;
  if (raw.psa10 !== undefined) {
    if (!raw.psa10 || typeof raw.psa10 !== 'object' || Array.isArray(raw.psa10)) throw new Error('バックアップの中身が壊れています（PSA10コレクション）。');
    psa10 = cleanPsa(raw.psa10);
  }
  const state = { ...emptyState(), counts, prices: prices ?? {}, session, history: history ?? [], collectionAdds: collectionAdds ?? [], wants: wants ?? {}, boxes: boxes ?? emptyBoxes(), psa10: psa10 ?? emptyPsa() };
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
    prices,
    priceCount: prices ? Object.values(prices).reduce((a, l) => a + l.length, 0) : 0,
    history,
    session,
    collectionAdds,
    wants,
    wantsSkipped,
    boxes,
    psa10,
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
    return { ...emptyState(), updatedAt: raw.updatedAt ?? null, migratedAt: raw.migratedAt ?? null, counts, prices: cleanPrices(raw.prices), session: cleanSession(raw.session), history: cleanHistory(raw.history), collectionAdds: cleanCollectionAdds(raw.collectionAdds), wants: cleanWants(raw.wants), boxes: cleanBoxes(raw.boxes), psa10: cleanPsa(raw.psa10) };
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
  return { ...top, counts, prices: v2.prices ?? {}, session: null, history: v2.history ?? [], collectionAdds: v2.collectionAdds ?? [], wants: v2.wants ?? {}, boxes: v2.boxes ?? emptyBoxes(), psa10: v2.psa10 ?? emptyPsa() };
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

  /** 相場データの合言葉（この端末だけに保存。サーバーには送らない） */
  async loadPriceKey() {
    let k = await this._get('priceKey');
    if (!k) { try { k = localStorage.getItem(this.name + '__pricekey'); } catch {} }
    return normalizePassphrase(k);
  }

  async savePriceKey(key) {
    const k = normalizePassphrase(key);
    if (!k) throw new Error('合言葉の形が正しくありません（24文字）。');
    const idb = await this._put('priceKey', k);
    let ls = false;
    try { localStorage.setItem(this.name + '__pricekey', k); ls = true; } catch {}
    if (!idb && !ls) throw new Error('この端末に保存できませんでした。');
  }

  async clearPriceKey() {
    await this._put('priceKey', null);
    try { localStorage.removeItem(this.name + '__pricekey'); } catch {}
  }

  /** 最後に正常に取得した公開の相場データ（なければ null）。取得に失敗しても消さない */
  async loadFeed() {
    const a = await this._get('feed');
    if (a) return a;
    try {
      return JSON.parse(localStorage.getItem(this.name + '__feed') ?? 'null');
    } catch {
      return null;
    }
  }

  async saveFeed(feed) {
    const idb = await this._put('feed', feed);
    let ls = false;
    try {
      localStorage.setItem(this.name + '__feed', JSON.stringify(feed));
      ls = true;
    } catch {}
    return idb || ls;
  }

  /** PSA10 の価格データ（最後に正常に取得したもの・Ver.2.1.0）。通常カードの相場とは別の保存場所 */
  async loadPsaFeed() {
    const a = await this._get('psaFeed');
    if (a) return a;
    try {
      return JSON.parse(localStorage.getItem(this.name + '__psafeed') ?? 'null');
    } catch {
      return null;
    }
  }

  async savePsaFeed(feed) {
    const idb = await this._put('psaFeed', feed);
    let ls = false;
    try {
      localStorage.setItem(this.name + '__psafeed', JSON.stringify(feed));
      ls = true;
    } catch {}
    return idb || ls;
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
