// Run pending migrations against DATABASE_URL and exit.
import { migrate, closePool } from '../src/db.js';

const r = await migrate();
console.log(JSON.stringify({ applied: r.applied, total: r.total }));
await closePool();
