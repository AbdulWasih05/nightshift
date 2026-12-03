// Read-only: per-item latency and model path for one night, slowest first, plus gaps between saved rows.
import { getPool } from '../../packages/core/src/db.ts';
const night = Number(process.argv[2] ?? 5);
const db = getPool();
const { rows } = await db.query(
  `SELECT i.repo, i.number, t.model_path, t.parse_ok, round(t.latency_ms / 1000.0) AS s, t.created_at,
          round(extract(epoch FROM t.created_at - lag(t.created_at) OVER (ORDER BY t.created_at))) AS gap_s
     FROM triage t JOIN items i ON i.id = t.item_id JOIN nights n ON n.id = t.night_id
    WHERE t.night_id = $1 AND t.prompt_version = n.prompt_version ORDER BY t.created_at`,
  [night],
);
const { rows: nr } = await db.query('SELECT started_at, finished_at, status, notes FROM nights WHERE id = $1', [night]);
console.log(JSON.stringify(nr[0]));
for (const r of rows) console.log(`${r.created_at.toISOString()} gap=${r.gap_s ?? '-'}s lat=${r.s}s ${r.model_path} parse=${r.parse_ok} ${r.repo}#${r.number}`);
await db.end();
