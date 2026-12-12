// Veritabanı bağlantısı ve tablolar.
// Bu servis yalnızca kendi veritabanına (session_db) bağlanır [20].
// Saga'nın durumu burada tutulur: servis yeniden başlasa da kaldığı yerden devam eder (analiz.md 4).
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  await pool.query(`
    -- Şarj oturumu. Durumlar analiz.md'deki durum diyagramıyla aynı.
    CREATE TABLE IF NOT EXISTS sessions (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id         UUID NOT NULL,
      station_id      UUID NOT NULL,
      connector_id    UUID NOT NULL,
      power_kw        NUMERIC(6,1),  -- soketin gücü; simülatör şarj hızını buna göre üretir
      status          TEXT NOT NULL CHECK (status IN ('CREATED','CONNECTOR_RESERVED','AUTHORIZED','CHARGING',
                        'STOPPING','COMPLETED','INTERRUPTED','BILLING','BILLED','CANCELLED','PAYMENT_FAILED')),
      stop_reason     TEXT,          -- DRIVER_STOP, OUT_OF_CREDIT, POWER_OUTAGE, ... (OCPP stoppedReason karşılığı [5])
      failure_reason  TEXT,          -- CANCELLED ise hangi adım neden başarısız oldu (arayüzde gösterilir)
      tariff_snapshot JSONB NOT NULL,-- oturum başındaki tarifenin kopyası; fatura bu fiyattan kesilir [11]
      hold_amount     NUMERIC(12,2) NOT NULL, -- ön provizyon = tahmini enerji x kWh fiyatı [29]-[31]
      start_meter_wh  BIGINT,        -- ilk ölçümdeki sayaç değeri
      last_meter_wh   BIGINT,        -- en büyük seqNo'lu ölçümdeki sayaç değeri
      last_seq_no     INTEGER,       -- sıra numarası: geç/eski ölçüm sonrakini ezmesin [2], [6]
      last_meter_at   TIMESTAMPTZ,   -- son ölçüm zamanı: 30 sn gelmezse HEARTBEAT_TIMEOUT [5], [7]
      idle_minutes    NUMERIC(8,2) NOT NULL DEFAULT 0,
      invoice         JSONB,         -- billing'den gelen fatura özeti (tutar, iade, satırlar)
      started_at      TIMESTAMPTZ,
      ended_at        TIMESTAMPTZ,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Bir sürücünün aynı anda en fazla bir süren oturumu olabilir (veritabanı seviyesinde kural)
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_session_per_user ON sessions (user_id)
      WHERE status IN ('CREATED','CONNECTOR_RESERVED','AUTHORIZED','CHARGING','STOPPING');

    -- Saga adımları: arayüz hangi adımın başarılı olduğunu, hangisinin geri alındığını buradan gösterir.
    CREATE TABLE IF NOT EXISTS saga_steps (
      id         BIGSERIAL PRIMARY KEY,
      session_id UUID NOT NULL REFERENCES sessions(id),
      step       TEXT NOT NULL CHECK (step IN ('RESERVE_CONNECTOR','PLACE_HOLD','START_CHARGING','RELEASE_CONNECTOR','CANCEL_HOLD')),
      result     TEXT NOT NULL CHECK (result IN ('SUCCEEDED','FAILED','COMPENSATED')),
      message    TEXT,
      at         TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Outbox: gönderilecek komut, durum değişikliğiyle AYNI işlemde buraya yazılır [18].
    CREATE TABLE IF NOT EXISTS outbox (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      routing_key TEXT NOT NULL,
      payload     JSONB NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_at     TIMESTAMPTZ
    );

    -- Aynı mesaj iki kez gelirse ikinci kez işlenmesin diye (idempotent tüketici) [18], [22].
    CREATE TABLE IF NOT EXISTS processed_messages (
      message_id   TEXT PRIMARY KEY,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

module.exports = { pool, initDb };
