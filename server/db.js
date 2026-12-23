const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl:
    (process.env.DATABASE_URL && process.env.DATABASE_URL.includes('neon.tech')) ||
    process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: false }
      : undefined,
});

async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT,
        email TEXT UNIQUE,
        password_hash TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS boards (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL DEFAULT 'Untitled Board',
        owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
        yjs_state BYTEA,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS room_states (
        room_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'Untitled Board',
        yjs_state BYTEA,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ai_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
        room_id TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        result JSONB,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE ai_jobs ADD COLUMN IF NOT EXISTS room_id TEXT;
      ALTER TABLE ai_jobs ALTER COLUMN board_id DROP NOT NULL;
    `);
    console.log('✅ Database tables ready!');
  } finally {
    client.release();
  }
}

module.exports = { pool, initDB };
