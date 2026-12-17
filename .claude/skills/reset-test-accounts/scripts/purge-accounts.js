// Deletes every auth user whose email is not in KEEP_EMAILS, plus every row that
// depends on them, following foreign keys (cascade or not) to any depth.
// One transaction: all or nothing. Runs where DATABASE_URL points at the database
// (e.g. inside the API machine). Usage: node purge-accounts.js list|delete
const { Client } = require('pg');
const mode = process.argv[2];
const keep = (process.env.KEEP_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
if (!['list', 'delete'].includes(mode) || keep.length === 0) {
  console.log('usage: KEEP_EMAILS=a@x,b@y node purge-accounts.js list|delete');
  process.exit(1);
}
const q = (id) => '"' + id.replace(/"/g, '""') + '"';
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const users = await c.query("select email from auth.users where lower(coalesce(email,'')) <> all($1) order by email", [keep]);
  const kept = await c.query("select email from auth.users where lower(coalesce(email,'')) = any($1) order by email", [keep]);
  console.log('keep:', kept.rows.map((r) => r.email).join(', ') || '(none found)');
  console.log('delete:', users.rows.map((r) => r.email || '(no email)').join(', ') || '(none)');
  if (mode === 'list' || users.rowCount === 0) return c.end();
  const fks = (await c.query(`
    select cn.nspname cs, cl.relname ct, a.attname ccol, pn.nspname ps, pl.relname pt, pa.attname pcol
    from pg_constraint k
    join pg_class cl on cl.oid = k.conrelid join pg_namespace cn on cn.oid = cl.relnamespace
    join pg_class pl on pl.oid = k.confrelid join pg_namespace pn on pn.oid = pl.relnamespace
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
    join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
    where k.contype = 'f' and array_length(k.conkey, 1) = 1`)).rows;
  const counts = {};
  async function purge(schema, table, where, path) {
    const key = schema + '.' + table;
    if (path.length > 15) throw new Error('foreign-key chain too deep at ' + key);
    const name = q(schema) + '.' + q(table);
    for (const f of fks.filter((f) => f.ps === schema && f.pt === table)) {
      const sub = `${q(f.ccol)} in (select ${q(f.pcol)} from ${name} where ${where})`;
      const child = f.cs + '.' + f.ct;
      if (child === key || path.includes(child)) {
        // A cycle (e.g. bookings <-> requests): unlink instead of recursing. The column must be nullable.
        await c.query(`update ${q(f.cs)}.${q(f.ct)} set ${q(f.ccol)} = null where ${sub}`);
        continue;
      }
      await purge(f.cs, f.ct, sub, [...path, key]);
    }
    const r = await c.query(`delete from ${name} where ${where}`);
    if (r.rowCount) counts[schema + '.' + table] = (counts[schema + '.' + table] || 0) + r.rowCount;
  }
  const lit = keep.map((e) => "'" + e.replace(/'/g, "''") + "'").join(',');
  try {
    await c.query('begin');
    await purge('auth', 'users', `lower(coalesce(email,'')) not in (${lit})`, []);
    await c.query('commit');
    console.log('deleted rows:', JSON.stringify(counts));
  } catch (e) {
    await c.query('rollback');
    console.log('ROLLBACK, nothing deleted:', e.code || '', e.message);
  }
  const left = await c.query('select email from auth.users order by email');
  console.log('left:', left.rows.map((r) => r.email).join(', '));
  await c.end();
})();
