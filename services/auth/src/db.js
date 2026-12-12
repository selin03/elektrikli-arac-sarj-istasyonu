// Veritabanı bağlantısı ve tablo kurulumu.
// Bu servis yalnızca kendi veritabanına (auth_db) bağlanır.
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

// Bağlantı bilgileri docker-compose.yml'deki ortam değişkenlerinden gelir.
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Servis açılırken tabloyu oluşturur (yoksa) ve hazır bir operatör hesabı ekler.
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name     TEXT NOT NULL,
      role          TEXT NOT NULL CHECK (role IN ('DRIVER', 'OPERATOR')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  // Kayıt ekranı sadece sürücü oluşturur; operatör hesabı sistemde hazır gelir.
  const email = process.env.SEED_OPERATOR_EMAIL;
  const password = process.env.SEED_OPERATOR_PASSWORD;
  if (email && password) {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, 'Operatör', 'OPERATOR')
       ON CONFLICT (email) DO NOTHING`,
      [email, hash]
    );
  }
}

module.exports = { pool, initDb };
