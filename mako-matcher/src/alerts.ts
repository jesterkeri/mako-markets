// Alerts (Phase A): a line on the Worker log and a row in the Durable Object's own bounded table. Delivery to
// Telegram is the operations track's (the watchdog does it today); nothing here reaches outside the Worker.
import { MAX_ALERT_ROWS } from './config';

export type Alert = (code: string, detail: string) => void;

export function makeAlert(sql: SqlStorage, now: () => number, log: (line: string) => void): Alert {
  return (code, detail) => {
    // Bound the text and strip anything unprintable; nothing from a request belongs in an alert unread.
    const d = detail.slice(0, 300).replace(/[^\x20-\x7e]/g, '');
    log(JSON.stringify({ matcherAlert: code, detail: d }));
    try {
      sql.exec(`INSERT INTO alerts (at, code, detail) VALUES (?, ?, ?)`, now(), code, d);
      sql.exec(`DELETE FROM alerts WHERE id <= (SELECT MAX(id) FROM alerts) - ?`, MAX_ALERT_ROWS);
    } catch {
      /* the log line above is the fallback */
    }
  };
}

/// The alerts table, the same in the market objects and the settler (slice brief: same table and log line).
export const ALERTS_TABLE = `CREATE TABLE IF NOT EXISTS alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, code TEXT NOT NULL, detail TEXT NOT NULL)`;

/// For a fault a tick or request meets again and again (a node or the settler down): one alert when the episode starts
/// and one each further UTC day it lasts, never a row per tick, which would push older alerts (a market stopped) out of
/// the capped table (adversary R35). `endEpisode` when the same step next succeeds. Uses the object's `meta` table.
export function alertEpisode(sql: SqlStorage, nowMs: number, alert: Alert, code: string, detail: string): void {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const r = sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE v <> excluded.v`, `alerting:${code}`, day);
  if (r.rowsWritten > 0) alert(code, detail);
}

export function endEpisode(sql: SqlStorage, code: string): void {
  sql.exec(`DELETE FROM meta WHERE k = ?`, `alerting:${code}`);
}
