const fs = require('fs');
const path = require('path');

/**
 * Runs versioned SQL migrations from a directory inside individual transactions,
 * recording applied filenames in schema_migrations.
 */
async function runSqlMigrations(pool, migrationsDir = path.join(__dirname, '..', 'migrations')) {
  if (!fs.existsSync(migrationsDir)) return { applied: [] };

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied = [];
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const { rows } = await client.query('SELECT filename FROM schema_migrations');
    const seen = new Set(rows.map((r) => r.filename));

    for (const file of files) {
      if (seen.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
  } finally {
    client.release();
  }
  return { applied };
}

module.exports = { runSqlMigrations };
