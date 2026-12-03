// Close a night whose workflow was terminated: mark it partial with a note. The digest is written by `nightshift digest`.
import { getPool } from '../../packages/core/src/db.ts';
import { finishNight } from '../../packages/core/src/nights.ts';
const [id, note] = [Number(process.argv[2]), process.argv[3] ?? ''];
const db = getPool();
const { rows } = await db.query('SELECT id, status, started_at, (SELECT count(*) FROM triage t WHERE t.night_id = n.id AND t.prompt_version = n.prompt_version) AS triaged FROM nights n WHERE id = $1', [id]);
console.log('before', rows[0]);
if (rows[0]?.status !== 'running') throw new Error(`night ${id} is not running`);
await finishNight(db, id, 'partial', note);
console.log('after', (await db.query('SELECT id, status, finished_at FROM nights WHERE id = $1', [id])).rows[0]);
await db.end();
