// Veritabanı bağlantısı ve tablo.
// Bu servis yalnızca kendi veritabanına (telemetry_db) bağlanır [20].
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  await pool.query(`
    -- Enerji ölçümleri, değiştirilmeden saklanır; enerji her zaman ölçümlerden hesaplanır [21].
    -- (session_id, seq_no) birincil anahtar: aynı ölçüm iki kez gelirse ikincisi yok sayılır (idempotent) [2], [6].
    CREATE TABLE IF NOT EXISTS meter_readings (
      session_id  UUID NOT NULL,
      seq_no      INTEGER NOT NULL,
      meter_wh    BIGINT NOT NULL,        -- kümülatif sayaç değeri (OCPP Energy.Active.Import.Register) [3]
      power_kw    NUMERIC(6,1),
      offline     BOOLEAN NOT NULL DEFAULT false, -- bağlantı kopukken oluşup geç gelen ölçüm
      timestamp   TIMESTAMPTZ NOT NULL,   -- cihazda oluştuğu an
      received_at TIMESTAMPTZ NOT NULL DEFAULT now(), -- sisteme ulaştığı an
      PRIMARY KEY (session_id, seq_no)
    );
  `);
}

module.exports = { pool, initDb };
