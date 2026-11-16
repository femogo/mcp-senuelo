// Two long-tail series that outlive the retention of `events` (migration 0005), run by the cron after the
// daily aggregates and before the purge:
//  - which paths that do not exist are requested (daily: requests_by_path_404 / visitors_by_path_404);
//  - the distinct texts of A2A messages (table a2a_texts, plus daily: requests_by_a2a_text / visitors_by_a2a_text).
// It keeps its own cursor, kv['longtail_through'], so days that `daily` aggregated before this existed are
// filled in from the rows still in `events`. Stored: paths, texts and counts. No IP hashes or User-Agents.
import { nextDay } from "./daily.ts";
import { OWN_ROW, VISITOR } from "./own.ts";
import { redact } from "./redact.ts";

// One read and one batch per run whatever the number of days: 7 D1 queries, out of 50 per invocation (Free plan).
const MAX_DAYS_PER_RUN = 7;
const TOP = 200;
const PATH_CHARS = 80;
const METRICS = ["requests_by_path_404", "visitors_by_path_404", "requests_by_a2a_text", "visitors_by_a2a_text"];
const DAY_MS = 86_400_000;

// As in src/daily.ts, a visitor counts as ours if it has a matching row that same UTC day.
const DAY = "substr(ts, 1, 10)";
const RANGE_SQL = `WITH own AS (SELECT DISTINCT ${DAY} || '|' || ${VISITOR} AS v FROM events WHERE ts >= ?1 AND ts < ?2 AND ${OWN_ROW}),
e AS (SELECT ${DAY} AS day, ${VISITOR} AS who, kind, rpc_method, path, status, purpose FROM events
  WHERE ts >= ?1 AND ts < ?2 AND ${DAY} || '|' || ${VISITOR} NOT IN (SELECT v FROM own))
SELECT 'p' AS d, day, LOWER(substr(path, 1, ${PATH_CHARS})) AS k, COUNT(*) AS r, COUNT(DISTINCT who) AS v FROM e
  WHERE status = 404 AND path IS NOT NULL AND path NOT LIKE '/c/%' GROUP BY day, k
UNION ALL
SELECT 't', day, purpose, COUNT(*), COUNT(DISTINCT who) FROM e
  WHERE kind = 'a2a' AND rpc_method IN ('message/send', 'message/stream', 'SendMessage') AND COALESCE(purpose, '') <> ''
  GROUP BY day, purpose`;

type Agg = { d: string; day: string; k: string; r: number; v: number };
type Cell = [day: string, metric: string, key: string, n: number];
type Text = { hash: string; text: string; first_day: string; last_day: string; n: number; senders: number };

async function hash16(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Turns the rows of RANGE_SQL into daily cells and a2a_texts rows. Texts from days before `textsFrom` are skipped.
export async function longtailFromAgg(rows: Agg[], textsFrom = ""): Promise<{ cells: Cell[]; texts: Text[] }> {
  const cells: Cell[] = [];
  const paths = new Map<string, Map<string, { r: number; v: number }>>();
  const texts = new Map<string, Text>();
  for (const row of rows) {
    const r = Number(row.r) || 0;
    const v = Number(row.v) || 0;
    if (row.d === "p") {
      // A path can carry something pasted by mistake: redact it, and merge the keys that become equal.
      const key = redact(row.k).text.slice(0, PATH_CHARS);
      if (!paths.has(row.day)) paths.set(row.day, new Map());
      const day = paths.get(row.day)!;
      const cell = day.get(key) ?? { r: 0, v: 0 };
      day.set(key, { r: cell.r + r, v: cell.v + v });
    } else if (row.day >= textsFrom) {
      const hash = await hash16(row.k);
      cells.push([row.day, "requests_by_a2a_text", hash, r], [row.day, "visitors_by_a2a_text", hash, v]);
      const t = texts.get(hash);
      if (!t) {
        texts.set(hash, { hash, text: row.k, first_day: row.day, last_day: row.day, n: r, senders: v });
      } else {
        if (row.day < t.first_day) t.first_day = row.day;
        if (row.day > t.last_day) t.last_day = row.day;
        t.n += r;
        t.senders += v;
      }
    }
  }
  for (const [day, byKey] of paths) {
    const list = [...byKey].map(([k, c]) => ({ k, ...c }));
    list.sort((a, b) => b.v - a.v || b.r - a.r || a.k.localeCompare(b.k));
    const keep = list.slice(0, TOP);
    const rest = list.slice(TOP);
    if (rest.length) keep.push({ k: "(other)", r: rest.reduce((s, x) => s + x.r, 0), v: rest.reduce((s, x) => s + x.v, 0) });
    for (const x of keep) cells.push([day, "requests_by_path_404", x.k, x.r], [day, "visitors_by_path_404", x.k, x.v]);
  }
  return { cells, texts: [...texts.values()] };
}

// Processes the pending days (up to MAX_DAYS_PER_RUN) and returns the last day processed so far (null if none).
// It never goes past `dailyThrough`: src/daily.ts replaces every cell of a day when it aggregates it.
export async function aggregateLongtail(env: Env, dailyThrough: string, now = Date.now()): Promise<string | null> {
  const state = await env.DB.prepare(
    "SELECT (SELECT value FROM kv WHERE key = 'longtail_through') AS t, (SELECT substr(MIN(ts), 1, 10) FROM events) AS f"
  ).first<{ t: string | null; f: string | null }>();
  const through = state?.t ?? null;
  const from = through ? nextDay(through) : state?.f ?? null;
  const y = new Date(now - DAY_MS).toISOString().slice(0, 10);
  const yesterday = dailyThrough < y ? dailyThrough : y;
  if (!from || from > yesterday) return through;
  let last = from;
  for (let i = 1; i < MAX_DAYS_PER_RUN && last < yesterday; i++) last = nextDay(last);
  const end = nextDay(last);

  const { results } = await env.DB.prepare(RANGE_SQL).bind(`${from}T00:00:00.000Z`, `${end}T00:00:00.000Z`).all<Agg>();
  const { cells, texts } = await longtailFromAgg(results ?? [], env.A2A_TEXTS_FROM || "");
  const keepDays = Number(env.A2A_TEXT_RETENTION_DAYS) || 730;
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM daily WHERE day >= ?1 AND day < ?2 AND metric IN (${METRICS.map((m) => `'${m}'`).join(", ")})`
    ).bind(from, end),
    env.DB.prepare(
      "INSERT INTO daily (day, metric, key, n) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), " +
      "json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?1)"
    ).bind(JSON.stringify(cells)),
    // The cursor moves in the same transaction, so a day is never added twice.
    env.DB.prepare(
      "INSERT INTO a2a_texts (hash, text, first_day, last_day, n, senders) " +
      "SELECT json_extract(value, '$.hash'), json_extract(value, '$.text'), json_extract(value, '$.first_day'), " +
      "json_extract(value, '$.last_day'), json_extract(value, '$.n'), json_extract(value, '$.senders') FROM json_each(?1) WHERE 1 " +
      "ON CONFLICT(hash) DO UPDATE SET n = n + excluded.n, senders = senders + excluded.senders, " +
      "first_day = MIN(first_day, excluded.first_day), last_day = MAX(last_day, excluded.last_day)"
    ).bind(JSON.stringify(texts)),
    env.DB.prepare("DELETE FROM a2a_texts WHERE last_day < ?").bind(new Date(now - keepDays * DAY_MS).toISOString().slice(0, 10)),
    env.DB.prepare(
      "INSERT INTO kv (key, value, updated_at) VALUES ('longtail_through', ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    ).bind(last, new Date(now).toISOString())
  ]);
  return last;
}
