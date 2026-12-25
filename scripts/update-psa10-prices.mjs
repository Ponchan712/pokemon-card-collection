// PSA10 買取価格の更新（Ver.2.1.0）：タシカネの PSA10 買取表を読み、暗号化した data/psa10-prices.enc を作る
//
// 1. 前回の data/psa10-prices.enc を合言葉（通常カードと同じ PRICES_KEY）で復号（できなければ止まる＝上書きしない）
// 2. 1日1回まで（前回の取得から20時間以内なら何もしない。--force で無視）
// 3. robots.txt を確かめてから一覧を全ページ読む（5秒間隔）。アクセスを断られた・robots.txt で拒否された → 自動取得を停止
//    （前回の価格は残し、停止した理由を記録。以後は --resume を付けるまで取得しない）
// 4. 価格が変わったカードだけ記録を足す（変わっていないカードは「今回も同じ価格」＝ current に入れる）
// 5. 圧縮・暗号化して data/psa10-prices.enc に書く（読める形の価格はどこにも書かない）
//
// 実行（PC での確認）：node tools/update-psa10-prices.mjs --local [--force] [--resume] [--from-raw=取得済みファイル]
//   --local：合言葉を PokemonCardCollection_pack\自動更新の合言葉.txt から読む（環境変数 PRICES_KEY があればそちら）
// 通常カードの相場（data/prices.enc・prices.yml）には触れない
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptFeed, decryptFeed, normalizePassphrase, preparePsa, parsePsaFeed, APP_ID } from '../js/core.js';
import { fetchAll, StopError, SOURCE, SITE, LIST_PATH, LIST_QUERY, priceKind } from './psa10-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENC = path.join(ROOT, 'data', 'psa10-prices.enc');
const args = new Set(process.argv.slice(2));
let KEY = process.env.PRICES_KEY;
if (!KEY && args.has('--local')) {
  const f = path.join(ROOT, '..', 'PokemonCardCollection_pack', '自動更新の合言葉.txt');
  if (fs.existsSync(f)) KEY = (fs.readFileSync(f, 'utf8').match(/[A-Z2-9]{4}(?:-[A-Z2-9]{4}){5}/) ?? [])[0];
}
if (!normalizePassphrase(KEY)) {
  console.log('::warning::合言葉（PRICES_KEY）がないため、PSA10の買取価格を更新しませんでした。');
  process.exit(0);
}

const catalog = preparePsa(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'psa10.json'), 'utf8')));
const bySid = new Map(catalog.cards.filter((c) => c.src?.tashikane).map((c) => [c.src.tashikane, c]));

let prev = null;
if (fs.existsSync(ENC)) prev = await decryptFeed(JSON.parse(fs.readFileSync(ENC, 'utf8')), KEY); // 失敗したらここで止まる
if (prev) parsePsaFeed(prev, catalog); // 形を確かめる（壊れていたら止まる）

const save = async (feed) => {
  parsePsaFeed(feed, catalog);
  fs.writeFileSync(ENC, JSON.stringify(await encryptFeed(feed, KEY)));
};

if (prev?.disabled && !args.has('--resume')) {
  console.log(`自動取得は停止中です（${prev.disabledReason}）。利用条件を確認してから --resume で再開してください。`);
  process.exit(0);
}
if (prev?.checkedAt && Date.now() - Date.parse(prev.checkedAt) < 20 * 3600 * 1000 && !args.has('--force')) {
  console.log(`前回の取得（${prev.checkedAt}）から20時間たっていないため、取得しません（1日1回まで）。`);
  process.exit(0);
}

const base = prev ?? { app: APP_ID, grade: 'PSA10', source: SOURCE, basis: '買取', url: `${SITE}${LIST_PATH}?${LIST_QUERY}`, note: 'タシカネ1店舗のPSA10買取価格（市場平均ではない）。個人用', cards: {} };
let got;
try {
  // --from-raw=ファイル：tools/fetch-psa10.mjs で取得済みのデータを使う（同じ日に取得元へ2回アクセスしない）
  const fromRaw = process.argv.find((a) => a.startsWith('--from-raw='));
  got = fromRaw ? JSON.parse(fs.readFileSync(fromRaw.slice(11), 'utf8')) : await fetchAll();
} catch (e) {
  if (e instanceof StopError) {
    // アクセスを断られた・robots.txt で拒否 → 取得を止める（回避しない）。前回の価格は残す
    const feed = { ...base, disabled: true, disabledReason: e.message, checkedAt: new Date().toISOString(), fetchedAt: base.fetchedAt ?? new Date().toISOString() };
    await save(feed);
    console.log(`::warning::${e.message}（前回の価格は残しました）`);
    process.exit(0);
  }
  console.error(`取得できませんでした（${e.message}）。前回の価格はそのまま残します（ファイルは変えません）。`);
  process.exit(1);
}

const cards = structuredClone(base.cards ?? {});
const current = [];
let changed = 0, same = 0, unknown = 0;
for (const r of got.rows) {
  const c = bySid.get(r.sid);
  if (!c) { unknown++; continue; } // 掲載カード一覧にない行（除外したカード・新しく載ったカード）は記録しない
  if (r.price === null) continue;
  const k = priceKind(r, c);
  const list = cards[c.id] ?? [];
  const last = list[list.length - 1];
  current.push(c.id);
  if (last && last.p === r.price && (last.k ?? '') === k) { same++; continue; }
  list.push({ p: r.price, at: got.fetchedAt, ...(k ? { k } : {}) });
  cards[c.id] = list;
  changed++;
}
const feed = { ...base, disabled: false, disabledReason: null, fetchedAt: got.fetchedAt, checkedAt: new Date().toISOString(), sourceUpdated: got.updated, sourceTotal: got.total, current, cards };
await save(feed);
const missing = catalog.cards.length - current.length;
console.log(`PSA10：取得元 ${got.total} 行・掲載カードで価格あり ${current.length} / ${catalog.cards.length} 種類（${((current.length / catalog.cards.length) * 100).toFixed(1)}%）・価格が変わった ${changed}・同じ ${same}・一覧にない行 ${unknown}・今回の一覧にない掲載カード ${missing}`);
console.log(`保存：data/psa10-prices.enc（暗号化済み・取得元の最終更新 ${got.updated ?? '不明'}）`);
