// 朝のメール用: 間をあけてやり直す fetch と、失敗理由の整形。
//
// 2026-08-26〜12-02 の99日で、必須データ（天気/慶良間）の取得失敗による縮退メールが7回出た
// （直近16日で5回）。当時は1回失敗したら即あきらめる作りで、しかも失敗理由を捨てとったため、
// どのデータ源がなぜ落ちたのかがログから分からんかった。
//   ・一時的な不調は、間をあけて取り直す
//   ・それでも落ちたら、落ちた先と理由を必ずログに残す
// daily-brief.js は import した瞬間に main() が走るため、テストできるよう別ファイルに分けとる

// やり直しの前に待つ時間。合計3回試す（即時 → 10秒後 → さらに30秒後）。
// 接続の時間切れ（約10秒）が3回続いても全体で1分半ほどに収まる
export const RETRY_WAITS_MS = [10 * 1000, 30 * 1000];

// エラーを1行にする。Node の fetch は本当の原因を err.cause に入れる
// （例: 表は "fetch failed"、cause.code が UND_ERR_CONNECT_TIMEOUT / ENOTFOUND）
export function describeError(err) {
  if (!err) return '理由不明';
  const parts = [err.name, err.message].filter(Boolean);
  const cause = err.cause;
  if (cause) parts.push(`原因: ${[cause.code, cause.message].filter(Boolean).join(' ') || String(cause)}`);
  return parts.join(' / ');
}

// 任意の取得処理を、間をあけてやり直す。fn が throw したら失敗とみなす。
// label … ログに出すデータ源の名前（例: '天気' '海況(kerama)' '警報・注意報'）
export async function withRetry(fn, {
  label = 'API',
  waits = RETRY_WAITS_MS,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  log = console.warn,
} = {}) {
  const total = waits.length + 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const value = await fn();
      if (attempt > 1) log(`✅ ${label}: ${attempt}回目で取得できました`);
      return value;
    } catch (err) {
      log(`⚠️ ${label}: 取得失敗（${attempt}/${total}回目）— ${describeError(err)}`);
      if (attempt >= total) throw new Error(`${label}: ${total}回試して取得できず — ${describeError(err)}`);
      await sleep(waits[attempt - 1]);
    }
  }
}

// JSON を返す URL 用。HTTP エラー（429・5xx など）も失敗として扱い、やり直す
export async function fetchJsonWithRetry(url, {
  label = 'API',
  timeoutMs = 15 * 1000,
  waits = RETRY_WAITS_MS,
  fetchImpl = globalThis.fetch,
  sleep,
  log,
} = {}) {
  return withRetry(async () => {
    const res = await fetchImpl(String(url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText ?? ''}`.trim());
    return res.json();
  }, { label, waits, ...(sleep && { sleep }), ...(log && { log }) });
}
