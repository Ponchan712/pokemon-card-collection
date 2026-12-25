// PSA10 買取価格の取得（共通部分・Ver.2.1.0）：タシカネ（tashikane.jp）の PSA10 買取表（ポケモン）を読む
// カード一覧の作成（tools/build-psa10.mjs）と価格の更新（tools/update-psa10-prices.mjs）の両方で使う
//
// 取得の決まり（承認③）
// - 読むのは公開の一覧ページ /list?type=psa&view=list&cat=pokemon だけ（robots.txt で許可。/api/ は拒否なので使わない）
// - 1ページ60件・5秒以上の間隔・名乗りの User-Agent。1日1回まで
// - 取得の前に robots.txt を確かめ、一覧ページが拒否されていたら取得しない（stop）
// - 403・429 などアクセスを断られたら、その時点で止める（再試行で回避しない）
// - 価格は「タシカネの買取価格」（1店舗の価格。市場平均ではない）
export const SITE = 'https://tashikane.jp';
export const LIST_PATH = '/list';
export const LIST_QUERY = 'type=psa&view=list&cat=pokemon';
export const SOURCE = 'タシカネ（PSA10買取価格）';
export const UA = 'PokemonCardCollection-personal/2.1 (personal, non-commercial; PSA10 buyback list, once a day, 5s interval)';
export const WAIT_MS = 5000;
export const PER_PAGE = 60;
/** タシカネの最低保証（2026-12-24 確認）：AR以上（SR除く）は 4,300円、それ以外（SR・RR・ミラー等）は 3,000円 */
export const GUARANTEE = { high: 4300, other: 3000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (h) => String(h).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

export class StopError extends Error {}

/** robots.txt の「User-agent: *」の規則で path が拒否されているか（最も長く一致した規則で判断） */
export function robotsDisallows(robots, path) {
  const groups = [];
  let cur = null, lastWasAgent = false;
  for (const raw of String(robots).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (k === 'allow' || k === 'disallow')) cur.rules.push({ allow: k === 'allow', p: v });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a.startsWith('pokemoncardcollection')));
  const use = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  let best = null;
  for (const g of use) for (const r of g.rules) {
    if (!r.p) continue;
    if (path.startsWith(r.p) && (!best || r.p.length > best.p.length || (r.p.length === best.p.length && r.allow))) best = r;
  }
  return !!best && !best.allow;
}

const RARITY = ['SAR', 'SSR', 'CSR', 'CHR', 'MUR', 'FUR', 'BWR', 'ACE', 'RRR', 'UR', 'HR', 'SR', 'AR', 'MA', 'RR', 'PR', 'TR', 'K', 'R', 'U', 'C', 'P', 'H', 'S', 'A'];
const RAR_RE = new RegExp(`\\s(${RARITY.join('|')})$`);

/**
 * カード名の表記を分ける：「名前 レアリティ: 加工違い」「名前【レアリティ】」「名前 (商品の補足)」
 * 戻り値 { name, rarity, variant, note }（推測で補わない。読み取れなければ空）
 */
export function splitTitle(title) {
  let t = String(title).trim(), variant = '', note = '', rarity = '';
  const c = t.match(/^(.*?)\s?[:：]\s?(.+)$/);
  if (c) { t = c[1].trim(); variant = c[2].trim(); }
  const br = [...t.matchAll(/【([^】]*)】/g)].map((m) => m[1].trim());
  t = t.replace(/\s*【[^】]*】/g, '').trim();
  for (const b of br) {
    if (RARITY.includes(b)) rarity = rarity || b;
    else if (b && b !== '-') variant = variant ? `${variant}・${b}` : b;
  }
  const p = t.match(/^(.*\S)\s+[(（]([^()（）]+)[)）]$/);
  if (p) { t = p[1]; note = p[2].trim(); }
  const r = t.match(RAR_RE);
  if (r) { rarity = rarity || r[1]; t = t.slice(0, -r[0].length).trim(); }
  return { name: t, rarity, variant, note };
}

/** 一覧ページ1枚を読む：{ total（全件数）, updated（最終更新の表示）, rows } */
export function parseListPage(html) {
  const total = html.match(/>([\d,]+)<\/span>件中/) || html.match(/([\d,]+)\s*(?:<!-- -->)?\s*件中/);
  if (!total) throw new Error('一覧ページの形式が想定と違います（件数がありません）');
  const upd = text(html).match(/最終更新\s*(\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{2})/);
  const rows = [];
  for (const li of html.split('<li class="border-b').slice(1)) {
    const m = li.match(/href="\/card\/([0-9a-f-]{36})"><span[^>]*>PSA10<\/span>([\s\S]*?)<\/a>/);
    if (!m) continue;
    const price = li.match(/text-lg font-bold[^>]*>([\d,]+)\s*(?:<!-- -->)?\s*<span/);
    const metaHtml = (li.match(/<div class="mt-0\.5[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '';
    const spans = [...metaHtml.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/g)].map((x) => text(x[1])).filter(Boolean);
    let product = '', code = '', num = '';
    const tags = [];
    for (const s of spans) {
      if (s === '減額なし' || s === '強化買取' || s === '取引が少ない' || s === '募集終了' || s === '受付終了') tags.push(s);
      else if (/[「」]/.test(s) || (!product && /[ぁ-んァ-ヶ一-龠]/.test(s) && !/^\S+$/.test(s))) product = product || s;
      else if (/^\S+ \S+$/.test(s) && !code) [code, num] = s.split(' ');
      else if (/^\S+$/.test(s) && !code) code = s;
      else if (!product) product = s;
    }
    const title = text(m[2]);
    rows.push({ sid: m[1], title, ...splitTitle(title), product, code, num, price: price ? parseInt(price[1].replace(/,/g, ''), 10) : null, boost: tags.includes('強化買取'), tags, guaranteeRow: /最低保証/.test(title) });
  }
  return { total: parseInt(total[1].replace(/,/g, ''), 10), updated: upd ? upd[1] : null, rows };
}

/** 取得元のページを取りに行く（名乗りの User-Agent。断られたら StopError） */
export async function fetchText(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,text/plain' }, redirect: 'follow' });
  if (res.status === 403 || res.status === 401 || res.status === 429 || res.status === 451) throw new StopError(`アクセスを断られました（HTTP ${res.status}）。取得を停止します。`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!res.url.startsWith(SITE + '/')) throw new StopError(`取得元の外に移動しました（${res.url}）。取得を停止します。`);
  return res.text();
}

/**
 * PSA10 の一覧を全ページ読む。getText(url) でページを取る（テストでは差し替える）。
 * robots.txt で一覧が拒否されていたら StopError。途中のページが読めなければ Error（部分的なデータで価格を上書きしない）
 */
export async function fetchAll({ getText = fetchText, wait = WAIT_MS, log = console.log, maxPages = 200 } = {}) {
  const robots = await getText(`${SITE}/robots.txt`);
  if (robotsDisallows(robots, `${LIST_PATH}?${LIST_QUERY}`) || robotsDisallows(robots, LIST_PATH)) throw new StopError('robots.txt で一覧ページが拒否されています。取得を停止します。');
  const rows = new Map();
  let total = null, updated = null, pages = 1;
  for (let page = 1; page <= pages; page++) {
    await sleep(wait);
    const p = parseListPage(await getText(`${SITE}${LIST_PATH}?${LIST_QUERY}${page > 1 ? `&page=${page}` : ''}`));
    if (page === 1) {
      total = p.total;
      updated = p.updated;
      pages = Math.min(maxPages, Math.ceil(total / PER_PAGE));
    } else if (p.total !== total) {
      throw new Error(`取得中に件数が変わりました（${total} → ${p.total}）。取り直してください。`);
    }
    for (const r of p.rows) rows.set(r.sid, r);
    if (page % 10 === 0 || page === pages) log(`タシカネ：${page}/${pages} ページ（${rows.size} 件）`);
  }
  if (rows.size < total * 0.95) throw new Error(`読み取れた件数が少なすぎます（${rows.size}／${total}）。`);
  return { total, updated, fetchedAt: new Date().toISOString(), rows: [...rows.values()] };
}

/** 価格の種類：g＝最低保証額と同じ（相場ではない可能性）、b＝強化買取（期間・数量限定の上乗せ）、どちらでもなければ通常買取 */
export function priceKind(row, card) {
  const high = /^(AR|SAR|CHR|CSR|HR|UR|MUR|MA|SSR|FUR|BWR)$/.test(card?.rarity ?? row.rarity ?? '');
  const g = row.price === GUARANTEE.high || (!high && row.price === GUARANTEE.other);
  return (g ? 'g' : '') + (row.boost ? 'b' : '');
}

// 通常版参考画像の対象（承認④）：加工・仕様だけが違うカード（1ED・各種ミラー・キラ・再販など）。
// イラストが違う可能性があるもの（SA・プロモ・旧裏・エラー・フルイラスト・別番号の注記・セット）は対象外
export const REF_VARIANT_RE = /^(1ED|ミラー|マスターボールミラー|モンスターボールミラー|モンスターボール\/オシャボミラー|エネルギーマークミラー|ロケット団マークミラー|キラ|再販|再版|復刻\/再販|ノーマル仕様)(?![^\s:：(（])/;
export const refEligible = (c) => !!(c.variant && REF_VARIANT_RE.test(c.variant) && !/[\[［]|SA|プロモ|旧裏|エラー|イラスト|セット/.test(c.variant) && c.code && c.number);
