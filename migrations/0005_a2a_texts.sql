-- Distinct A2A message texts, kept beyond the retention of `events`. Built by the cron in src/longtail.ts.
-- One row per distinct text (already redacted and truncated when it was logged). No identifiers: no IP hashes,
-- User-Agents, context or task ids. Our own test traffic is left out (same rule as `daily`).
-- A row is deleted A2A_TEXT_RETENTION_DAYS after the text was last received.
CREATE TABLE IF NOT EXISTS a2a_texts (
  hash      TEXT    PRIMARY KEY,       -- SHA-256 of `text`, first 16 hex chars
  text      TEXT    NOT NULL,
  first_day TEXT    NOT NULL,          -- YYYY-MM-DD (UTC)
  last_day  TEXT    NOT NULL,
  n         INTEGER NOT NULL,          -- messages received with this text
  senders   INTEGER NOT NULL           -- visitors per day, summed over days (a sender on two days counts twice)
);
-- The same cron also adds to `daily` (no schema change): requests_by_path_404 / visitors_by_path_404 (key = path
-- that returned 404) and requests_by_a2a_text / visitors_by_a2a_text (key = hash above).
-- kv['longtail_through'] holds the last day processed.
