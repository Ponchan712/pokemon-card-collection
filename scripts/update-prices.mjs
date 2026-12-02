// 買取相場の自動更新（GitHub Actions で毎日実行。公開リポジトリでは scripts/update-prices.mjs）
//
// 1. 前回までの相場データ data/prices.enc を合言葉（環境変数 PRICES_KEY＝GitHub の Secrets）で復号
// 2. pokemoncard151.com の4ページを読み、今回の記録日の買取価格を追加（tools/prices-lib.mjs）
// 3. 圧縮して暗号化し、data/prices.enc に書く（読める形の価格はどこにも書かない）
// 新しい記録がなければファイルを変えない。復号できないときは上書きしない（履歴を失わない）
//
// 実行：PRICES_KEY=… node scripts/update-prices.mjs [--seed=相場ファイル.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareCatalog, encryptFeed, decryptFeed, parseFeed } from '../js/core.js';
import { collect, fetchPage, makeFeed } from './prices-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENC = path.join(ROOT, 'data', 'prices.enc');
const KEY = process.env.PRICES_KEY;
if (!KEY) {
  // 合言葉（Secrets）が未設定のあいだは何もしない（失敗扱いにしない。読める形の価格は絶対に書かない）
  console.log('::warning::PRICES_KEY（合言葉）が Secrets に設定されていないため、相場の更新をしませんでした。');
  process.exit(0);
}

const catalog = prepareCatalog(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cards.json'), 'utf8')));
let prev = null, prevRaw = null;
if (fs.existsSync(ENC)) {
  prevRaw = await decryptFeed(JSON.parse(fs.readFileSync(ENC, 'utf8')), KEY); // 失敗したらここで止まる（上書きしない）
  prev = parseFeed(prevRaw, catalog);
}
const seedArg = process.argv.find((a) => a.startsWith('--seed='));
if (!prev && seedArg) prev = parseFeed(JSON.parse(fs.readFileSync(seedArg.slice(7), 'utf8')), catalog);
const prevCards = prev ? Object.fromEntries(Object.entries(prev.cards).map(([id, l]) => [id, l.map(({ p, at }) => ({ p, at }))])) : {};

// 省かれたカードの補完は1日1回まで（取得元への負担を小さくする）
const supplement = !prevRaw?.supplementAt || Date.now() - Date.parse(prevRaw.supplementAt) > 20 * 3600 * 1000;
const { cards, latest, added } = await collect(catalog, prevCards, (code, kind) => fetchPage(code, kind), { supplement });
if (fs.existsSync(ENC) && added === 0) {
  console.log('新しい記録はありません（取得元がまだ更新されていない）。ファイルは変えません。');
  process.exit(0);
}
// 取得日時：今回の最終記録日と前回のうち新しい方（古い日付に戻さない）
const cand = [latest ? `${latest}T00:00:00+09:00` : null, prev?.fetchedAt].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
const feed = { ...makeFeed(cards, null), fetchedAt: cand.at(-1), supplementAt: supplement ? new Date().toISOString() : prevRaw?.supplementAt ?? null };
parseFeed(feed, catalog); // 形を確かめてから書く
fs.writeFileSync(ENC, JSON.stringify(await encryptFeed(feed, KEY)));
console.log(`保存：data/prices.enc（暗号化済み）`);
