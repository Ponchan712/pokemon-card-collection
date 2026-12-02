// 買取相場の取得（共通部分）：pokemoncard151.com の「価格推移」ページから、カードごとの買取平均を読み取って照合する
// PC の tools/fetch-prices.mjs と、GitHub Actions の scripts/update-prices.mjs の両方で使う
//
// - 取得するのは4ページだけ（1シリーズ1ページ）、1.5秒間隔。名乗りの User-Agent を付ける
// - 読み取るのは「買取」（複数の買取店の平均）だけ。「販売」は使わない。「—」（買取価格の掲載なし）は価格なし（0円にしない）
// - カードの照合：シリーズ・番号表記（番号/総数）・レアリティ・カード名がすべて一致したカードが1枚だけのとき。推測しない
// - 取得元の「集計開始時の価格」は、こちらが取得した価格ではないので記録しない（変動は2回目の取得から）
import { normalize } from '../js/core.js';

export const SOURCE = 'pokemoncard151.com（買取平均）';
export const SITE = 'https://www.pokemoncard151.com';
export const UA = 'PokemonCardCollection-personal/1.7 (personal, non-commercial; 4 pages, up to twice a day)';
export const PAGES = {
  M5: '/chronicle.php?p=m5-price-history',
  M6: '/chronicle.php?p=storm-emeralda-price-history',
  M6a: '/chronicle.php?p=30th-celebration-price-history',
  M7: '/chronicle.php?p=m7-price-history',
};
/** 日本時間の日付（YYYY-MM-DD）。記録の日時は書き方（+09:00／Z）が違っても同じ日として比べる */
export const jstDate = (iso) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yen = (s) => (s && /¥[\d,]+/.test(s) ? parseInt(s.replace(/[^\d]/g, ''), 10) : null);
const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

/** ページを読む：{ exp, last（最終記録日）, first（集計開始日）, rows: [{ rarity, number, total, name, buyStart, buyLast }] } */
export function parsePage(html) {
  const head = html.match(/<div class="sep" data-exp="([^"]+)" data-first="(\d{4}-\d{2}-\d{2})" data-last="(\d{4}-\d{2}-\d{2})"/);
  if (!head) throw new Error('ページの形式が想定と違います（価格推移の見出しがありません）');
  const rows = [];
  for (const m of html.matchAll(/<details class="sep-item" id="c(\d+)">([\s\S]*?)<\/summary>/g)) {
    const b = m[2];
    const meta = b.match(/<span class="sep-meta"><b>([^<]*)<\/b>\s*([^<]*)<\/span>/);
    const name = b.match(/<span class="sep-name">([\s\S]*?)<i class="sep-arrow">/);
    // 買取の欄：<span>開始時の価格</span><span>→最新の価格</span>（変動がなければ1つ、掲載がなければ「—」）
    const buy = b.match(/<span class="sep-cell"><small>買取<\/small>((?:\s*<span>[^<]*<\/span>)*)/);
    if (!meta || !name || !buy) continue;
    const spans = [...buy[1].matchAll(/<span>([^<]*)<\/span>/g)].map((x) => x[1]);
    const num = text(meta[2]).match(/^(\S+)\/(\S+)$/);
    rows.push({
      site: m[1],
      rarity: text(meta[1]),
      number: num ? num[1] : text(meta[2]),
      total: num ? num[2] : null,
      name: text(name[1]),
      buyStart: yen(spans[0]),
      buyLast: yen(spans[1]?.replace(/^→/, '') ?? spans[0]),
    });
  }
  return { exp: head[1], first: head[2], last: head[3], rows };
}

/** 名前の表記ゆれだけをそろえる：文字参照（&amp;）・XY時代のメガ記号「M」（MサーナイトEX＝メガサーナイトEX） */
const nameKey = (n) => normalize(String(n).replace(/&amp;/g, '&').replace(/^M(?=[ァ-ヶー])/, 'メガ'));

/** 照合：シリーズ・番号表記・レアリティ・名前がすべて一致するカードが1枚だけのとき、そのカード管理ID */
export function matchRows(catalog, code, rows) {
  const series = catalog.series.find((s) => s.code === code);
  const out = [], miss = [];
  for (const r of rows) {
    // 番号は「番号/総数」の表記全体で比べる（ミュウRGBは「R/RGB」）。
    // 取得元のレアリティ欄が空 ＝ レアリティ記号なし（こちらの「なし」）、またはレアリティが番号表記に入っているカード（R/RGB の RGB）
    const label = r.total ? `${r.number}/${r.total}` : r.number;
    const rarityOk = (c) => c.rarity === r.rarity || (r.rarity === '' && (c.rarity === 'なし' || label.split('/').includes(c.rarity)));
    const hits = series.cards.filter((c) => (c.numberLabel ?? `${c.number}/${c.numberTotal}`) === label
      && rarityOk(c) && nameKey(c.name) === nameKey(r.name));
    if (hits.length === 1) out.push({ id: hits[0].id, ...r });
    else miss.push({ ...r, reason: hits.length ? `候補が${hits.length}枚（1つに決まらない）` : '一致するカードなし' });
  }
  return { out, miss };
}

/**
 * 4ページを読み、前回までの記録（prevCards）に今回の記録日の価格を足す。
 * getHtml(code) がページの HTML を返す。読めなかったシリーズは前回までの価格をそのまま残す。
 * 戻り値：{ cards, latest（最終記録日）, report, added（追加した記録の数） }
 */
export async function collect(catalog, prevCards, getHtml, { wait = 1500, log = console.log } = {}) {
  const cards = structuredClone(prevCards ?? {});
  const report = { at: new Date().toISOString(), source: SOURCE, series: {}, missing: {} };
  let latest = null, added = 0;
  const codes = Object.keys(PAGES);
  for (const [i, code] of codes.entries()) {
    if (i && wait) await sleep(wait);
    let page;
    try {
      page = parsePage(await getHtml(code));
      if (page.exp !== code) throw new Error(`別のシリーズ（${page.exp}）のページです`);
    } catch (e) {
      report.series[code] = { error: e.message };
      log(`${code}：取得できませんでした（${e.message}）。前回までの価格はそのまま残します。`);
      continue;
    }
    const { out, miss } = matchRows(catalog, code, page.rows);
    const at = `${page.last}T00:00:00+09:00`; // 取得元の最終記録日
    let priced = 0;
    for (const r of out) {
      if (r.buyLast === null) continue; // 「—」＝買取価格の掲載なし（0円ではない）
      priced++;
      const list = cards[r.id] ?? [];
      if (!list.some((x) => jstDate(x.at) === page.last)) { list.push({ p: r.buyLast, at }); added++; }
      cards[r.id] = list.sort((a, b) => a.at.localeCompare(b.at));
    }
    const total = catalog.series.find((s) => s.code === code).cards.length;
    report.series[code] = { listed: page.rows.length, matched: out.length, priced, total, last: page.last };
    report.missing[code] = miss;
    if (!latest || page.last > latest) latest = page.last;
    log(`${code}：掲載 ${page.rows.length}・照合 ${out.length}・買取価格あり ${priced} ／ ${total} 種類（最終記録日 ${page.last}）${miss.length ? `　照合できない ${miss.length} 件` : ''}`);
  }
  const all = catalog.series.reduce((n, s) => n + s.cards.length, 0);
  const ids = Object.keys(cards).filter((id) => catalog.byId.has(id));
  report.total = { priced: ids.length, total: all };
  log(`全体：${ids.length} ／ ${all} 種類（${((ids.length / all) * 100).toFixed(1)}%）・今回追加した記録 ${added} 件`);
  return { cards, latest, report, added };
}

/** 取得元のページを取りに行く（名乗りの User-Agent、リダイレクトは取得元の中だけ） */
export async function fetchPage(code) {
  const res = await fetch(SITE + PAGES[code], { headers: { 'User-Agent': UA }, redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!res.url.startsWith(SITE + '/')) throw new Error(`取得元の外に移動しました（${res.url}）`);
  return res.text();
}

/** 相場データ（アプリが読む形） */
export function makeFeed(cards, fetchedDate, prevFetchedAt = null) {
  return {
    app: 'pokemon-card-collection',
    source: SOURCE,
    basis: '買取',
    url: `${SITE}/price/history.php`,
    note: '複数の買取店の平均（取得元の表示）。個人用：公開・配布しない',
    fetchedAt: fetchedDate ? `${fetchedDate}T00:00:00+09:00` : prevFetchedAt,
    checkedAt: new Date().toISOString(),
    cards,
  };
}
