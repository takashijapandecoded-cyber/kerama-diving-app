import nodemailer from 'nodemailer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIVE_POINTS, LOCATIONS } from '../js/config.js'; // 座標は js/config.js が唯一の正（ここに写しを持たん）
import { calcScore, findCurrentHourIndex, warningScoreCap, pointWarningCap, capNoteText, warningsUnavailable, calendarIcon, tidePeaksForDay, tidePeriods, isCurrentFresh } from '../js/score.js'; // アプリと同一ロジック（重複コピー禁止・不一致バグ再発防止）
import { parseWarnings, fetchWarningsViaXml } from '../js/warnings.js'; // 警報・注意報の取得・解析もアプリと共用
import { fetchJsonWithRetry, withRetry, describeError } from './fetch-retry.js'; // 間をあけたやり直しと、失敗理由の記録
import { fetchTyphoons, pickPrimary, dailyOutlook, waveMaxByDate, approachWindow, probabilityCutoffHour, probabilityMissing } from '../js/typhoon.js'; // 台風もアプリと同じ判定を使う

// ── 設定（GitHub Secrets から環境変数で渡す） ──────────────
const GMAIL_USER     = process.env.GMAIL_USER;
const GMAIL_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const TO_EMAIL       = process.env.TEST_EMAIL || process.env.TO_EMAIL; // テスト時はTEST_EMAILを優先
const APP_URL        = process.env.APP_URL ?? '';

// アプリスコア履歴の記録先（このリポジトリ内のCSV。ワークフローが自動コミットする）
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCORE_HISTORY_CSV = path.join(__dirname, 'score-history.csv');

// フェッチのタイムアウト（1つのAPIの無応答でジョブ全体が固まるのを防ぐ）
const FETCH_TIMEOUT_MS = 15 * 1000;

// ── APIフェッチ ────────────────────────────────────────────
async function fetchWeather() {
  const url = new URL('https://api.open-meteo.com/v1/jma');
  const p = url.searchParams;
  p.set('latitude',   LOCATIONS.naha.lat);
  p.set('longitude',  LOCATIONS.naha.lon);
  p.set('current',    'temperature_2m,wind_speed_10m,wind_direction_10m,weathercode');
  p.set('hourly',     'temperature_2m,wind_speed_10m,wind_direction_10m,weathercode');
  p.set('daily',      'weathercode,wind_speed_10m_max');
  p.set('timezone',   'Asia/Tokyo');
  p.set('forecast_days', '7');
  // 風速は m/s（気象庁・船・ダイビングの標準単位）。api.js と揃えとる
  p.set('wind_speed_unit', 'ms');
  return fetchJsonWithRetry(url, { label: '天気(Open-Meteo JMA)', timeoutMs: FETCH_TIMEOUT_MS });
}

async function fetchMarine(locKey) {
  const { lat, lon } = LOCATIONS[locKey];
  const url = new URL('https://marine-api.open-meteo.com/v1/marine');
  const p = url.searchParams;
  p.set('latitude',  lat);
  p.set('longitude', lon);
  p.set('hourly', 'wave_height,swell_wave_period,sea_level_height_msl,sea_surface_temperature');
  p.set('timezone', 'Asia/Tokyo');
  p.set('forecast_days', '7');
  // 前日ぶんも取る。今日0時の満干潮は「前の値」が無いと落ちるため（js/api.js と同じ理由）
  p.set('past_days', '1');
  return fetchJsonWithRetry(url, { label: `海況(${locKey})`, timeoutMs: FETCH_TIMEOUT_MS });
}

// 全ダイビングポイントを1回のマルチ座標リクエストで取得（DIVE_POINTSと同じ並びの配列で返る）
async function fetchDivePoints() {
  const url = new URL('https://marine-api.open-meteo.com/v1/marine');
  const p = url.searchParams;
  p.set('latitude',  DIVE_POINTS.map(d => d.lat).join(','));
  p.set('longitude', DIVE_POINTS.map(d => d.lon).join(','));
  p.set('hourly', 'wave_height,swell_wave_period,ocean_current_velocity,ocean_current_direction');
  p.set('timezone', 'Asia/Tokyo');
  p.set('forecast_days', '2');
  return fetchJsonWithRetry(url, { label: 'ポイント別海況', timeoutMs: FETCH_TIMEOUT_MS });
}

// 気象庁: 沖縄本島地方の警報・注意報
// 第一候補: 防災情報XML（正式配信） / 予備: bosai JSON（2026/7に停止歴あり）
// 警報が取れん日はスコアに上限が掛かる（WARNING_SCORE_CAPS.unavailable）ため、
// 一瞬の不調で落とさんよう、天気・海況と同じく間をあけてやり直す（2026-12-04）
async function fetchWarningsJma() {
  return withRetry(async () => {
    try {
      return await fetchWarningsViaXml();
    } catch {
      const res = await fetch('https://www.jma.go.jp/bosai/warning/data/warning/471000.json', { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return res.json();
    }
  }, { label: '警報・注意報' });
}

// ── 警報・注意報欄を生成 ───────────────────────────────────
function buildWarningsSection(warningsJson) {
  const parsed = parseWarnings(warningsJson);
  // 取得失敗も正直に伝える（セクション省略だと「警報なし」と区別がつかんため。2026-07-19 評議会）
  if (!parsed) {
    return `\n━━━ 発表中の警報・注意報 ━━━\n⚠️ 警報情報を取得できませんでした\n→ 最新は https://www.jma.go.jp/bosai/warning/ で確認してください\n`;
  }

  // 鮮度ガード発動: 古いデータで誤誘導せず、正直に伝える
  if (parsed.stale) {
    const lastStr = parsed.reportDatetime
      ? new Date(parsed.reportDatetime).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' })
      : '不明';
    return `\n━━━ 発表中の警報・注意報 ━━━\n⚠️ 気象庁の警報データが更新停止中のため表示できません（最終更新: ${lastStr}）\n→ 最新は https://www.jma.go.jp/bosai/warning/ で確認してください\n`;
  }

  // 発表が数日前のこともある（平穏時は新規発表が無い＝前回発表が有効のまま）ため日付込みで表示
  const timeStr = parsed.reportDatetime
    ? new Date(parsed.reportDatetime).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '';
  const header = `━━━ 発表中の警報・注意報（気象庁${timeStr ? ` ${timeStr}発表` : ''}） ━━━`;

  if (!parsed.items.length) {
    return `\n${header}\n✅ 現在、警報・注意報はありません\n`;
  }
  const lines = parsed.items.map(w =>
    `${w.emoji} ${w.name}（${w.allAreas ? '全域' : w.areaLabels.join('・')}）`
  );
  return `\n${header}\n${lines.join('\n')}\n`;
}

// ── 風向変換 ───────────────────────────────────────────────
function degToCompass(deg) {
  const dirs = ['北','北東','東','南東','南','南西','西','北西'];
  return dirs[Math.round(deg / 45) % 8];
}

// ── スコアラベル（メール専用の文言） ───────────────────────
function scoreText(score) {
  if (score == null) return '⚠️ 判定不能（データ取得失敗）— 気象庁の発表と現地の海況で判断してください';
  if (score >= 9) return '🌊 絶好のコンディション！';
  if (score >= 7) return '✅ 良好なコンディション';
  if (score >= 5) return '⚠️ まずまず、注意して';
  if (score >= 4) return '⚠️ 要注意（初心者は慎重に）';
  if (score >= 2) return '🚫 出港困難';
  return '⛔ 安全優先でキャンセル推奨';
}

// ── 潮汐ピーク検出 ─────────────────────────────────────────
function fmtTime(isoStr) { return isoStr.slice(11, 16); }

// ── 台風セクション ─────────────────────────────────────────
// 優くんが最初に見るのは朝5時のメール。アプリを開かんとその日の台風が
// 分からんのでは片手落ちなので、本文にも出す。判定はアプリと同一のロジック
// 'YYYY-MM-DD' → '8/26(水)'。本文の他の日付表記と揃える（先頭ゼロを付けん）
function tcDay(d) {
  return `${Number(d.date.slice(5, 7))}/${Number(d.date.slice(8, 10))}(${d.weekday})`;
}

function tcNo(t) {
  const n = /^\d{4}$/.test(t?.number ?? '') ? Number(String(t.number).slice(2)) : null;
  return n ? `台風${n}号` : (t?.category ?? '熱帯低気圧');
}

// 予報点の時刻ラベル。M/D(曜)HH時（最接近を「幅」で書くために時刻まで出す）
function tcTime(iso) {
  const d = new Date(iso);
  const date = d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short' });
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', hour12: false }).format(d);
  return `${date}${Number(hour)}時`;
}

function buildTyphoonSection(result, outlook) {
  const head = '━━━ 台風 ━━━';
  if (!result || result.status === 'unavailable') {
    return `${head}\n⚠️ 台風情報を取得できませんでした。気象庁の発表をご確認ください。\n`;
  }
  const list = result.typhoons ?? [];
  if (!list.length) return `${head}\n✅ 発生中の台風はありません\n`;

  // 一部の台風だけ取得できとらん場合、残りが遠いものばかりやと「影響なし」に見える
  const partialNote = result.status === 'partial'
    ? `\n⚠️ 発生中のうち${result.missing}つは詳細を取得できていません。気象庁でご確認ください。` : '';

  const primary = result.primary;
  if (!primary) {
    // 「確率が取れた上で全部0%」のときだけ影響なしと言い切れる。
    // 確率が取れとらんのに安全を断定すると、実際は接近しとる日に誤誘導する
    // （2026-08-25 実測: フィード不通で199kmの18号がこの文に化けた）
    if (probabilityMissing(list)) {
      return `${head}\n⚠️ ${list.length}つ発生中ですが、暴風域に入る確率を取得できませんでした\n→ 最新は https://www.jma.go.jp/bosai/typhoon/ で確認してください${partialNote}\n`;
    }
    return `${head}\n✅ ${list.length}つ発生中ですが、慶良間が暴風域に入る予測はありません${partialNote}\n`;
  }

  const days = (outlook ?? []).map(d => {
    const pct  = d.percent == null ? ' —' : `${String(d.percent).padStart(2)}%`;
    const wave = d.waveMax == null ? '波 —' : `波${d.waveMax.toFixed(1)}m`;
    const mark = d.percent != null && d.percent >= 50 ? ' ⚠️' : '';
    return `  ${d.isToday ? '今日' : '　　'} ${tcDay(d).padEnd(9)} 暴風域${pct}  ${wave}${mark}`;
  }).join('\n');

  const hit = (outlook ?? []).find(d => d.percent != null && d.percent >= 50);
  const a = primary.analysis;
  const cutoff = probabilityCutoffHour(primary);
  const cutoffLabel = cutoff != null ? `${cutoff}時` : '';
  // 確率が取れとらんときに「最大 0%」と書くと、予報が暴風域の内側を通しとっても安全に読める
  const unknownPct = primary.probabilityStatus === 'unavailable';
  const lead = unknownPct
    ? '⚠️ 暴風域に入る確率を取得できませんでした'
      + (primary.everInsideStorm ? '\n　 気象庁の予報では、慶良間が暴風域の内側に入る見込みです'
        : primary.everInsideGale ? '\n　 気象庁の予報では、慶良間が強風域の内側に入る見込みです' : '')
      + '\n→ 最新は https://www.jma.go.jp/bosai/typhoon/ で確認してください'
    : hit
      ? `⚠️ ${tcDay(hit)}${cutoffLabel} までに暴風域に入る確率 ${hit.percent}%`
      : `暴風域に入る確率 最大 ${primary.probabilitySummary?.max ?? 0}%`;
  // primary 以外の確率も取れとらんなら「影響はありません」と断定できん
  const othersUnknown = probabilityMissing(list.filter(t => t !== primary));
  const win = approachWindow(primary);
  const nearestLine = win
    ? `\n${tcTime(win.fromTime)}〜${tcTime(win.toTime)} にかけて ${win.withinKm}km以内まで接近`
    : '';

  return `${head}
🌀 ${tcNo(primary)} ${primary.name ?? ''}（${a ? `慶良間まで${a.distanceKm}km` : '位置不明'}${a?.windMs != null ? ` / 最大風速${a.windMs}m/s` : ''}）
${lead}${nearestLine}

${days}
  ※ 上の確率は「その日の${cutoffLabel || '同時刻'}までに慶良間・粟国諸島が暴風域に入る」累積値です（気象庁）${win?.coarse ? '\n  ※ 接近の時刻に幅があるのは、この先の予報が24時間刻みになるためです' : ''}
${list.length > 1 ? `  ※ ほか${list.length - 1}つ発生中${othersUnknown ? 'ですが、暴風域に入る確率は取得できていません' : 'ですが、慶良間への影響はありません'}\n` : ''}${partialNote ? partialNote + '\n' : ''}`;
}

// ── 週間スコア生成 ─────────────────────────────────────────
function weeklyScores(weather, kerama) {
  const days     = weather.daily.time;
  const windMax  = weather.daily.wind_speed_10m_max;
  const wCode    = weather.daily.weathercode;
  const mTimes   = kerama.hourly.time;
  const mWaves   = kerama.hourly.wave_height;

  return days.map((dateStr, i) => {
    const dayWaves = mTimes
      .map((t, idx) => t.startsWith(dateStr) ? mWaves[idx] : null)
      .filter(v => v != null);
    // 欠損を「良好」な値（波1.0m・風10・快晴）で埋めると、データが無い日ほど
    // 高得点に見えるという逆転が起きる。判定不能のまま返す（評議会 裁可項目1・renderCalendar と同じ）
    const maxWave = dayWaves.length ? Math.max(...dayWaves) : undefined;
    const score = calcScore({
      waveHeight: maxWave,
      windSpeed:  windMax[i],   // m/s（APIで指定済み）
      weatherCode: wCode[i],
      swellPeriod: 8,
    });
    const icon = calendarIcon(score);
    const date = new Date(dateStr + 'T00:00:00+09:00');
    const dayLabel = date.toLocaleDateString('ja-JP', { weekday: 'short', month: 'numeric', day: 'numeric', timeZone: 'Asia/Tokyo' });
    return { dayLabel, score, icon };
  });
}

// 営業時間帯（7〜16時）でスコアが最も低くなる時刻を探す。
// 朝5時スナップショットと分けて記録することで、キャリブレーションのズレが
// 「式の見立てが違う」のか「朝と日中で海況が変わっただけ」なのかを区別できるようにする
function worstScore716(weather, kerama, todayStr) {
  const wTimes = weather.hourly.time;
  let worst = null;
  for (let i = 0; i < wTimes.length; i++) {
    const t = wTimes[i];
    if (!t.startsWith(todayStr)) continue;
    const hr = parseInt(t.slice(11, 13));
    if (hr < 7 || hr > 16) continue;
    const mIdx = kerama.hourly.time.indexOf(t);
    if (mIdx < 0) continue;
    const s = calcScore({
      waveHeight:  kerama.hourly.wave_height?.[mIdx],
      windSpeed:   weather.hourly.wind_speed_10m?.[i],   // m/s（APIで指定済み）
      weatherCode: weather.hourly.weathercode?.[i],
      swellPeriod: kerama.hourly.swell_wave_period?.[mIdx],
    });
    if (s == null) continue;
    if (worst == null || s < worst.score) worst = { score: s, time: t.slice(11, 16) };
  }
  return worst;
}

// アプリスコア履歴をCSVに追記（優くんのキャリブレーション記録と突き合わせるため）。
// このリポジトリ内のファイルに直接書き込み、ワークフロー側でコミット・プッシュする
// （Google側の設定が一切要らんよう、あえてこの方式にしとる）。
// 副次機能であり安全機能ではないため、失敗してもメール送信は止めない
// CSVの列。score5am / scoreWorst716 は「上限を掛けん素のモデル出力」、
// scoreShown / cap は「実際に優くんが見た値」と「その日の上限」。
// 2026-08-25 より前の行は score5am に上限つきの値が入っとる（capped="yes" の4行が該当）。
// 過去の行は書き換えず、以降の行だけを正しい意味で積む
const CSV_COLUMNS     = ['date', 'score5am', 'capped', 'scoreWorst716', 'worstTime', 'warnings', 'scoreShown', 'cap'];
const CSV_COLUMNS_OLD = ['date', 'score5am', 'capped', 'scoreWorst716', 'worstTime', 'warnings'];

function appendScoreHistory({ todayStr, rawScore, shownScore, capped, cap, worst, parsedWarnings }) {
  try {
    // 警報を確かめられんかった日は、空欄（＝発表なし）と区別して残す
    const warningNames = warningsUnavailable(parsedWarnings)
      ? (parsedWarnings ? '(更新停止)' : '(取得失敗)')
      : parsedWarnings.items.map(w => w.name).join('/');
    const csvEscape = v => `"${String(v).replace(/"/g, '""')}"`;
    const row = [
      todayStr,
      rawScore ?? '',                                        // 素のモデル出力
      capped ? 'yes' : '',
      worst?.score ?? '',                                    // 日中の最低も素の値
      worst?.time ?? '',
      warningNames,
      shownScore ?? '',                                      // メールに出した値
      cap,                                                   // 適用した上限（無ければ10）
    ].map(csvEscape).join(',') + '\n';

    if (!fs.existsSync(SCORE_HISTORY_CSV)) {
      fs.writeFileSync(SCORE_HISTORY_CSV, CSV_COLUMNS.join(',') + '\n' + row);
      return;
    }
    // 同じ日付の行がすでにあれば追記しない（同日の再実行対策）
    const existing = fs.readFileSync(SCORE_HISTORY_CSV, 'utf8');
    if (existing.includes(`\n"${todayStr}"`)) return;

    // 列を増やしたぶん見出しだけ足す。データ行には一切触らん
    // （古い行は列が短いまま＝「その頃は記録しとらんかった」という事実をそのまま残す）
    const firstLine = existing.split('\n', 1)[0];
    if (firstLine === CSV_COLUMNS_OLD.join(',')) {
      fs.writeFileSync(SCORE_HISTORY_CSV, CSV_COLUMNS.join(',') + existing.slice(firstLine.length));
    }
    fs.appendFileSync(SCORE_HISTORY_CSV, row);
  } catch (err) {
    console.error('⚠️ スコア履歴のCSV記録に失敗（メール送信には影響なし）:', err.message);
  }
}

// ── ポイント別コンディション欄を生成 ───────────────────────
const DIVE_POINTS_HEAD = '\n━━━ ポイント別コンディション（優先度順） ━━━\n';

function buildDivePointsSection(divePoints, weather, parsedWarnings) {
  // 見出しごと消すと「今日はたまたま省略された」のか「取得に失敗した」のか判別できん。
  // 警報・台風セクションと同じく、取得失敗も正直に書く（2026-08-25 レビュー）
  if (!divePoints || !Array.isArray(divePoints)) {
    return `${DIVE_POINTS_HEAD}⚠️ ポイント別データを取得できませんでした\n→ 最新は https://www.jma.go.jp/bosai/ で確認してください\n`;
  }

  // 欠損は埋めず判定不能に落とす（webと同じフェイルセーフ。2026-07-19 評議会）
  const fresh       = isCurrentFresh(weather.current?.time);
  const windSpeed   = fresh ? weather.current.wind_speed_10m : undefined;   // m/s（APIで指定済み）
  const weatherCode = fresh ? weather.current.weathercode    : undefined;

  const lines = DIVE_POINTS.map((point, i) => {
    const hourly = divePoints[i]?.hourly;
    if (!hourly) return `🤿 ${point.name}:  データ取得失敗`;

    const idx    = findCurrentHourIndex(hourly.time ?? []);
    const wave   = idx >= 0 ? hourly.wave_height?.[idx] : undefined;
    const swellP = idx >= 0 ? hourly.swell_wave_period?.[idx] : undefined;
    // Marine APIは current_velocity_unit を無視して常に km/h を返すため、ここだけ変換が要る
    const curV   = idx >= 0 ? hourly.ocean_current_velocity?.[idx] : undefined;   // km/h
    const curD   = idx >= 0 ? hourly.ocean_current_direction?.[idx] : undefined;

    const rawScore = calcScore({ waveHeight: wave, windSpeed, weatherCode, swellPeriod: swellP });
    // このポイントのエリアに出とる警報で上限（webと同じルール。警報が取れとらん日は全ポイント上限）
    const score = rawScore == null ? null : Math.min(rawScore, pointWarningCap(parsedWarnings, point.warnKey));
    const icon = score == null ? '❔' : score >= 7 ? '✅' : score >= 4 ? '⚠️' : '❌';

    const waveStr  = wave   != null ? `波${wave.toFixed(1)}m` : '波--';
    const swellStr = swellP != null ? `うねり${swellP.toFixed(0)}s` : 'うねり--';
    const curStr   = curV   != null ? `潮流${(curV / 3.6).toFixed(1)}m/s${curD != null ? '(' + degToCompass(curD) + ')' : ''}` : '潮流--';
    const scoreStr = score != null ? `${score}/10 ${icon}` : `判定不能 ${icon}`;
    return `🤿 ${point.name}:  ${waveStr} ${swellStr} ${curStr}  ${scoreStr}`;
  });

  return `${DIVE_POINTS_HEAD}${lines.join('\n')}\n`;
}

// ── メール本文を生成 ───────────────────────────────────────
function buildEmailBody({ score, capped = false, weather, naha, route, kerama, divePoints, warningsJson, parsedWarnings, todayStr, hIdx = -1, worst = null, cap = 10, typhoons = null, tcOutlook = null }) {
  const curFresh = isCurrentFresh(weather.current?.time);
  const windMs   = curFresh && weather.current.wind_speed_10m != null ? weather.current.wind_speed_10m.toFixed(1) : '--';
  const windDeg  = curFresh ? weather.current.wind_direction_10m : undefined;
  const windDir  = windDeg != null ? degToCompass(windDeg) : '';

  // 那覇・航路は取得失敗（null）でもメール全体は止めず -- で縮退する
  const nahaIdx    = naha  ? findCurrentHourIndex(naha.hourly.time)  : -1;
  const routeIdx   = route ? findCurrentHourIndex(route.hourly.time) : -1;
  const nahaWave   = nahaIdx  >= 0 ? naha.hourly.wave_height?.[nahaIdx]?.toFixed(1)  ?? '--' : '--';
  const routeWave  = routeIdx >= 0 ? route.hourly.wave_height?.[routeIdx]?.toFixed(1) ?? '--' : '--';
  const keramaWave = hIdx >= 0 ? kerama.hourly.wave_height?.[hIdx]?.toFixed(1) ?? '--' : '--';
  const sst        = hIdx >= 0 ? kerama.hourly.sea_surface_temperature?.[hIdx]?.toFixed(1) ?? '--' : '--';

  // 潮汐は窓の作り方も検出も js/score.js の tidePeaksForDay に集約（自前コピーを置かない）。
  // 窓を別々に書いて2回やらかしとる: 23時の干潮が落ちる（8/24）／0時のピークが落ちる（8/25）
  const peakTimes   = kerama.hourly.time;
  const peakHeights = kerama.hourly.sea_level_height_msl ?? [];
  const todayPeaks  = tidePeaksForDay(peakTimes, peakHeights, todayStr);
  const highs = todayPeaks.filter(p => p.type === 'high');
  const lows  = todayPeaks.filter(p => p.type === 'low');

  const tPeriods   = tidePeriods(todayPeaks);
  const risingStr  = tPeriods.filter(p => p.type === 'rising') .map(p => `${p.from}→${p.to}`).join(' / ') || '--';
  const fallingStr = tPeriods.filter(p => p.type === 'falling').map(p => `${p.from}→${p.to}`).join(' / ') || '--';

  // 時刻別予報（7〜16時）
  const wTimes = weather.hourly.time;
  const wTemps = weather.hourly.temperature_2m;
  const wWinds = weather.hourly.wind_speed_10m;
  const wHDirs = weather.hourly.wind_direction_10m;
  const hourRows = wTimes.reduce((acc, t, i) => {
    if (!t.startsWith(todayStr)) return acc;
    const hr = parseInt(t.slice(11, 13));
    if (hr < 7 || hr > 16) return acc;
    const mIdx = kerama.hourly.time.indexOf(t);
    // ?? '--' が無いと、値が null の時間に「undefined℃」「風undefinedm/s」がそのまま
    // メールで届く（Open-Meteo はモデルが持たん変数を全 null 配列で返す）
    const wave = (mIdx >= 0 ? kerama.hourly.wave_height?.[mIdx]?.toFixed(1) : null) ?? '--';
    const dir  = wHDirs?.[i] != null ? degToCompass(wHDirs[i]) : '';
    acc.push(`  ${t.slice(11,16)}  ${wTemps[i]?.toFixed(0) ?? '--'}℃  風${wWinds[i]?.toFixed(1) ?? '--'}m/s(${dir})  波${wave}m`);
    return acc;
  }, []);

  // 週間スコア
  const weekly = weeklyScores(weather, kerama)
    .map(d => `  ${d.dayLabel}: ${d.score != null ? d.score + '/10' : '判定不能'} ${d.icon}`)
    .join('\n');

  const nowLabel = new Date().toLocaleTimeString('ja-JP', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit',
  });

  // 日中(7〜16時)の最低スコア。上限は本文でも適用する（気象庁の警報を本文だけ黙殺せんため）。
  // CSVに記録する素の値とはここで意図的にズレる（記録は系列の連続性を優先）
  const worstShown = worst?.score != null ? Math.min(worst.score, cap) : null;
  const gap = score != null && worstShown != null ? score - worstShown : 0;
  const worstLine = worstShown != null
    ? `\n📉 日中(7〜16時)の最低: ${worstShown}/10（${worst.time}頃）` +
      (gap >= 2 ? '\n⚠️ 今の値より日中の方が荒れます。出港前に時刻別予報を確認してください' : '')
    : '';

  const urlLine = APP_URL ? `\n詳細はアプリで: ${APP_URL}` : '';

  return `優くん、おはようございます！今日の慶良間コンディションです 🤿

━━━ 今日の出港判断 ━━━
コンディションスコア: ${score != null ? `${score}/10` : '判定不能'}（${nowLabel}時点）
${scoreText(score)}${capped ? '\n' + capNoteText(parsedWarnings) : ''}${worstLine}
${buildWarningsSection(warningsJson)}
${buildTyphoonSection(typhoons, tcOutlook)}
━━━ 3地点の状況 ━━━
📍 那覇港沖:  波${nahaWave}m / 風${windMs}m/s ${windDir}
⛵ 航路中間:  波${routeWave}m
🤿 慶良間沖:  波${keramaWave}m / 海水温${sst}℃
${buildDivePointsSection(divePoints, weather, parsedWarnings)}
━━━ 今日の潮汐（慶良間） ━━━
🔼 満潮: ${highs.map(p => `${fmtTime(p.time)} (${p.height.toFixed(1)}m)`).join('  ') || '--'}
🔽 干潮: ${lows.map(p => `${fmtTime(p.time)} (${p.height.toFixed(1)}m)`).join('  ') || '--'}
🔼 上げ潮帯: ${risingStr}（干潮→満潮）
🔽 下げ潮帯: ${fallingStr}（満潮→干潮）

━━━ 時刻別予報（7:00〜16:00） ━━━
${hourRows.join('\n')}

━━━ 週間コンディション（その日の最大波ベース）━━━
${weekly}
${urlLine}

※ 本メールは気象・海況の参考情報です。出港・ダイビングの最終判断は、
　必ず気象庁の発表と現地の海況で行ってください。安全を保証するものではありません。
---


Don't forget anything! Have a safe and fun dive! 🤿🌊


このメールはGitHub Actionsで毎朝5時に自動送信されています。
`;
}

// ── メイン処理 ─────────────────────────────────────────────
// ── 判定を出せんときの縮退メール ────────────────────────────
// 無音は「メールが来んかった」としか伝わらず、優くんは理由も対処も分からん。
// 数字は一切出さんまま「今日は自動判定を出せません」とだけ伝え、一次情報へ誘導する。
// 「わからんときは、わからんと言う」= 欠損を良好値で埋めんのと同じ考え方
const JMA_OKINAWA_URL = 'https://www.jma.go.jp/bosai/warning/#area_type=offices&area_code=471000';

function buildDegradedBody(reason) {
  return `優くん、おはようございます。

⚠️ 本日は自動判定をお休みします

${reason}
安全のため、スコアの表示を見合わせています。

お手数ですが、本日は気象庁の発表を直接ご確認ください。
${JMA_OKINAWA_URL}

復旧までしばらくお待ちください。

━━━━━━━━━━━━━━━━━━━━
※ 本メールは気象・海況の参考情報です。出港・ダイビングの最終判断は、
　必ず気象庁の発表と現地の海況で行ってください。安全を保証するものではありません。
`;
}

async function sendMail(subject, body) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: GMAIL_USER, pass: GMAIL_PASSWORD },
  });
  await transporter.sendMail({
    from: `"慶良間ダイビング気象" <${GMAIL_USER}>`,
    to: TO_EMAIL,
    subject,
    text: body,
  });
}

function dateLabelJst() {
  return new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' });
}

// 縮退メールを送って終了する（スコア履歴CSVには何も書かん）
async function bailOut(reason, dryRun) {
  const body = buildDegradedBody(reason);
  if (dryRun) {
    console.log(body);
    console.log('(DRY_RUN: 縮退メールの送信をスキップ)');
    return;
  }
  await sendMail(`⚠️ 今日の慶良間 自動判定をお休みします ／ ${dateLabelJst()}`, body);
  console.log(`⚠️ 縮退メールを送信 → ${TO_EMAIL}（理由: ${reason.replace(/\n/g, ' ')}）`);
}

// DRY_RUN は '1' のときだけ有効
function isDryRun() { return process.env.DRY_RUN === '1'; }

// 5:20 の2本目として起動されたか（ワークフローの second_run 入力）。
// 2本目は、5時の通常メールが出とらん日にだけここまで来る（.github/workflows/morning-brief.yml の見張り）
function isSecondRun() { return process.env.SECOND_RUN === '1'; }
const RESEND_LEAD = '※ 5時の定時配信で判定をお届けできなかったため、改めてお送りします。\n\n';

// 通常メールの送信を試みたか（想定外エラー時に縮退メールを重ねて送らんための印）
let mailSent = false;

async function main() {
  // DRY_RUN は '1' のときだけ有効（'0' や 'false' が真になる文字列判定バグを修正）。
  // DRY_RUN 時は資格情報なしで本文確認できる
  const dryRun = isDryRun();
  if (!dryRun && (!GMAIL_USER || !GMAIL_PASSWORD || !TO_EMAIL)) {
    console.error('環境変数 GMAIL_USER / GMAIL_APP_PASSWORD / TO_EMAIL を設定してください');
    process.exit(1);
  }

  // ワークフローが回帰テストの結果を渡してくる。落ちとるなら解析結果を信用できんので、
  // データを取りにも行かず縮退メールだけ送る
  if (process.env.SAFETY_TESTS_FAILED === '1') {
    await bailOut('気象庁のデータ形式に想定外の変化を検出したため、', dryRun);
    return;
  }

  console.log('📡 データ取得中...');
  const results = await Promise.allSettled([
    fetchWeather(),
    fetchMarine('naha'),
    fetchMarine('route'),
    fetchMarine('kerama'),
    fetchDivePoints(),
    fetchWarningsJma(),
    fetchTyphoons(),
  ]);
  const [weather, naha, route, kerama, divePoints, warningsJson, typhoonsRaw] = results.map(r => r.status === 'fulfilled' ? r.value : null);
  // 落ちたデータ源と理由を必ずログに残す。以前はここで理由を捨てとったため、
  // 縮退メールが7回出ても「何が・なぜ落ちたか」が後から追えんかった（2026-12-03 総点検）
  const SOURCE_NAMES = ['天気', '海況(naha)', '海況(route)', '海況(kerama)', 'ポイント別海況', '警報・注意報', '台風'];
  results.forEach((r, i) => {
    if (r.status === 'rejected') console.error(`❌ 取得できず: ${SOURCE_NAMES[i]} — ${describeError(r.reason)}`);
  });
  if (!weather || !kerama) {
    // 以前はここで黙って終了しとった（優くんには何も届かん）
    console.error('⚠️ 必須データ（天気/慶良間）の取得に失敗しました。縮退メールを送ります。');
    await bailOut('気象・海況データの取得に失敗したため、', dryRun);
    return;
  }

  const todayStr = new Date().toLocaleDateString('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).replace(/\//g, '-').slice(0, 10);

  // 現在時刻がデータに無い（＝古い・凍結）場合は -1 → 判定不能に落とす。
  // 欠損を良好値（波1.0m等）で埋めるフォールバックは廃止（2026-07-19 評議会 裁可項目1）
  const hIdx = findCurrentHourIndex(kerama.hourly.time ?? []);
  const currentWave = hIdx >= 0 ? kerama.hourly.wave_height?.[hIdx] : undefined;
  // 天気APIの current が凍結しとる場合、古い凪の風と最新の波を合成して満点が出る。
  // 海況と同じく時刻を検証してから使う（アプリ側 js/app.js と同じルール）
  const weatherFresh = isCurrentFresh(weather.current?.time);
  const currentWind = weatherFresh ? weather.current.wind_speed_10m : undefined;   // m/s（APIで指定済み）
  const rawScore = calcScore({
    waveHeight:  currentWave,
    windSpeed:   currentWind,
    weatherCode: weatherFresh ? weather.current.weathercode : undefined,
    swellPeriod: hIdx >= 0 ? kerama.hourly.swell_wave_period?.[hIdx] : undefined,
  });
  // 気象庁の警報・注意報が発表中はスコアに上限（webと同じルール）
  const parsedWarnings = parseWarnings(warningsJson);
  const cap    = warningScoreCap(parsedWarnings);
  const score  = rawScore == null ? null : Math.min(rawScore, cap);
  const capped = rawScore != null && cap < rawScore;

  // 日中(7〜16時)の最低スコア。朝5時の値だけでは「朝は凪でも昼から荒れる日」を見落とすため、
  // CSVに記録するだけでなく本文にも出す（記録しても優くんの目に入らんかったら意味がない）
  const worst = worstScore716(weather, kerama, todayStr);

  // 台風: アプリと同じ判定で、慶良間にいちばん効く1つと日別の見通しを作る。
  // 取得できとらん場合も status を保ったまま渡し、本文で区別できるようにする
  const typhoons  = typhoonsRaw ?? { status: 'unavailable', typhoons: [] };
  typhoons.primary = pickPrimary(typhoons.typhoons);
  const tcOutlook = typhoons.primary ? dailyOutlook(typhoons.primary, waveMaxByDate(kerama)) : null;

  const secondRun = isSecondRun();
  const body = (secondRun ? RESEND_LEAD : '')
    + buildEmailBody({ score, capped, weather, naha, route, kerama, divePoints, warningsJson, parsedWarnings, todayStr, hIdx, worst, cap, typhoons, tcOutlook });

  // DRY_RUN=1 なら送信せずに本文を表示して終了（ローカルテスト用。シート記録も行わない）
  if (dryRun) {
    console.log(body);
    console.log(`(DRY_RUN: メール送信スキップ / スコア: ${score ?? '判定不能'})`);
    return;
  }

  // CSVには上限を掛けん素の値を記録する。以前はコメントだけがそう書いてあって、
  // 実際は上限つきの score を渡しとった（2026-08-25 レビューで発覚。8/6 の score5am=3 は
  // 波浪警報の上限そのもので、モデルの出力やなかった）。見せた値は scoreShown 列に残す
  mailSent = true;   // 送信を試みた印。これ以降の失敗で縮退メールを重ねて送らん
  await sendMail(
    `${secondRun ? '【再送】' : ''}🌊 今日の慶良間 コンディション ${score != null ? `${score} out of 10` : '判定不能'} ／ ${dateLabelJst()}`,
    body,
  );

  // 今日の行は「通常メールを送れた」印も兼ねる（5:20 の2本目がこれを見て、送るかどうか決める）。
  // そのため必ず送信が済んでから書く。先に書くと、送信に失敗した朝に2本目が「送信済み」と
  // 誤解して何も送らん。テスト送信（TEST_EMAIL）は優くんに届いとらんため書かん
  if (!process.env.TEST_EMAIL) {
    appendScoreHistory({ todayStr, rawScore, shownScore: score, capped, cap, worst, parsedWarnings });
  }

  console.log(`✅ メール送信完了 → ${TO_EMAIL} (スコア: ${score ?? '判定不能'})`);
}

// 途中で想定外のエラーが起きても、無音では終わらせん。
// 以前はここで即終了しとったため、APIが HTTP 200 で中身の欠けたデータを返した日は
// 通常メールも縮退メールも届かんかった（2026-12-04 の点検で再現）。
// 数字を一切出さん縮退メールを送ってから、ジョブは失敗として残す
main().catch(async err => {
  console.error('エラー:', err);
  if (!mailSent) {
    try {
      await bailOut('メールの作成中にエラーが発生したため、', isDryRun());
    } catch (e) {
      console.error('❌ 縮退メールも送れませんでした:', e);
    }
  }
  process.exit(1);
});
