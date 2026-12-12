// Veritabanı bağlantısı, tablolar ve başlangıç verisi (seed).
// Bu servis yalnızca kendi veritabanına (station_db) bağlanır [20].
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stations (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name       TEXT NOT NULL,
      address    TEXT NOT NULL,
      city       TEXT,
      operator   TEXT,            -- istasyonun işletmecisi (ör. Eşarj, ZES)
      latitude   DOUBLE PRECISION,
      longitude  DOUBLE PRECISION,
      source     TEXT,            -- verinin nereden geldiği (gerçek veri için kaynak)
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Tarife: AC ve DC için ayrı kWh fiyatı + işgaliye bedeli. Başlatma ücreti YOK (EPDK, RG 33202) [13].
    -- Eski tarifeler silinmez; en son valid_from tarihli kayıt geçerli tarifedir.
    CREATE TABLE IF NOT EXISTS tariffs (
      id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      station_id          UUID NOT NULL REFERENCES stations(id),
      ac_price_per_kwh    NUMERIC(10,2) NOT NULL CHECK (ac_price_per_kwh >= 0),
      dc_price_per_kwh    NUMERIC(10,2) NOT NULL CHECK (dc_price_per_kwh >= 0),
      price_source        TEXT,         -- "resmi tarife: ..." veya "doldurulmuş: ... medyanı"
      idle_fee_per_minute NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (idle_fee_per_minute >= 0),
      idle_grace_minutes  INTEGER NOT NULL DEFAULT 10 CHECK (idle_grace_minutes >= 0),
      currency            TEXT NOT NULL DEFAULT 'TRY',
      valid_from          TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Soket durumu OCPP konnektör durumlarına benzer [1], [7].
    CREATE TABLE IF NOT EXISTS connectors (
      id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      station_id         UUID NOT NULL REFERENCES stations(id),
      code               TEXT NOT NULL,
      type               TEXT NOT NULL CHECK (type IN ('CCS2', 'TYPE2', 'CHADEMO')),
      power_kw           NUMERIC(6,1) NOT NULL CHECK (power_kw >= 1),
      status             TEXT NOT NULL DEFAULT 'AVAILABLE'
                         CHECK (status IN ('AVAILABLE', 'RESERVED', 'CHARGING', 'FAULTED')),
      current_session_id UUID,      -- soketi kilitleyen oturum (semantik kilit) [19]
      UNIQUE (station_id, code)
    );

    -- İşlenmiş RabbitMQ mesajları: aynı mesaj iki kez gelirse tekrar işlenmez [18], [22].
    CREATE TABLE IF NOT EXISTS processed_messages (
      message_id   TEXT PRIMARY KEY,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await seedStations();
}

// seed/stations.json dosyasındaki gerçek istasyonları, veritabanı boşsa bir kez ekler.
async function seedStations() {
  const file = path.join(__dirname, '..', 'seed', 'stations.json');
  if (!fs.existsSync(file)) return;

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM stations');
  if (rows[0].n > 0) return; // daha önce eklenmiş

  const stations = JSON.parse(fs.readFileSync(file, 'utf8'));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of stations) {
      const st = await client.query(
        `INSERT INTO stations (name, operator, address, city, latitude, longitude, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [s.name, s.operator, s.address, s.city, s.latitude, s.longitude, s.source]
      );
      const stationId = st.rows[0].id;
      await client.query(
        `INSERT INTO tariffs (station_id, ac_price_per_kwh, dc_price_per_kwh,
                              idle_fee_per_minute, idle_grace_minutes, price_source)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [stationId, s.tariff.acPricePerKwh, s.tariff.dcPricePerKwh,
         s.tariff.idleFeePerMinute, s.tariff.idleGraceMinutes, s.tariff.priceSource]
      );
      for (const c of s.connectors) {
        await client.query(
          `INSERT INTO connectors (station_id, code, type, power_kw) VALUES ($1, $2, $3, $4)`,
          [stationId, c.code, c.type, c.powerKw]
        );
      }
    }
    await client.query('COMMIT');
    console.log(JSON.stringify({ service: 'station-service', msg: `seed: ${stations.length} istasyon eklendi` }));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, initDb };
