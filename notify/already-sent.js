// 5:20 の2本目用: 今日の通常メールがすでに出とるかを確かめる。
//
// 朝のジョブは cron-job.org が 5:00 と 5:20 の2回起動する（2026-12-04 裁可・案B）。
//   ・1本目が通常メールを送れた日 → 2本目は何もせず終わる
//   ・1本目が縮退メールやった日、そもそも起動せんかった日 → 2本目が改めて送る
// 目印はスコア履歴CSVの今日の行。この行は「通常メールを送れた実行」だけが書く
// （縮退メール・試し実行・テスト送信では書かん）。
// 目印が読めんときは「まだ送っとらん」とみなす（無音より二重送信の方がまし）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function todayJst(now = new Date()) {
  return now.toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/\//g, '-');
}

export function alreadySent(csvText, dateStr) {
  if (typeof csvText !== 'string' || !dateStr) return false;
  return csvText.split('\n').some(line => line.startsWith(`"${dateStr}",`));
}

// 直接実行されたときだけ動く: 結果を GitHub Actions の出力（already=true/false）に書く
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let sent = false;
  try {
    const csv = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'score-history.csv'), 'utf8');
    sent = alreadySent(csv, todayJst());
  } catch (err) {
    console.warn(`⚠️ スコア履歴を読めんため、未送信として進めます: ${err.message}`);
  }
  console.log(sent ? `✅ ${todayJst()} の通常メールは送信済み。2本目は何もせず終わります` : `📨 ${todayJst()} の通常メールはまだ出とらん。2本目が送ります`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `already=${sent}\n`);
}
