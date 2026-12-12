// Veritabanı bağlantısı ve tablolar.
// Bu servis yalnızca kendi veritabanına (billing_db) bağlanır [20].
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  await pool.query(`
    -- Cüzdan: her sürücünün bir cüzdanı vardır. Para tutarları kuruş hassasiyetinde (NUMERIC 12,2).
    CREATE TABLE IF NOT EXISTS wallets (
      user_id     UUID PRIMARY KEY,
      balance     NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),     -- kullanılabilir bakiye
      held_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (held_amount >= 0), -- bloke edilen (provizyon)
      debt        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (debt >= 0),        -- tahsil edilemeyen borç
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Cüzdan hareketleri: her para hareketi silinmeden kaydedilir (denetlenebilirlik).
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id    UUID NOT NULL,
      type       TEXT NOT NULL CHECK (type IN ('TOP_UP','HOLD_PLACED','HOLD_CANCELLED','CAPTURED','RELEASED')),
      amount     NUMERIC(12,2) NOT NULL,
      session_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Ön provizyon: oturum başına en fazla bir tane (UNIQUE session_id).
    -- HELD -> CANCELLED (Saga telafisi) veya HELD -> CAPTURED (tahsilat) [14], [15].
    CREATE TABLE IF NOT EXISTS holds (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      session_id UUID NOT NULL UNIQUE,
      user_id    UUID NOT NULL,
      amount     NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      status     TEXT NOT NULL CHECK (status IN ('HELD','CANCELLED','CAPTURED')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at  TIMESTAMPTZ
    );

    -- Fatura: kesinleştikten sonra değiştirilmez [11]. Satırlar calculate-invoice'tan gelir (JSON).
    CREATE SEQUENCE IF NOT EXISTS invoice_no_seq;
    CREATE TABLE IF NOT EXISTS invoices (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_no      TEXT NOT NULL UNIQUE,
      session_id      UUID NOT NULL UNIQUE,
      user_id         UUID NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('PAID','FREE','PAYMENT_FAILED')),
      stop_reason     TEXT NOT NULL,
      energy_kwh      NUMERIC(10,3) NOT NULL,
      lines           JSONB NOT NULL,
      total           NUMERIC(12,2) NOT NULL,
      hold_amount     NUMERIC(12,2) NOT NULL,
      refunded_amount NUMERIC(12,2) NOT NULL,
      currency        TEXT NOT NULL DEFAULT 'TRY',
      note            TEXT,
      issued_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Alacak kaydı (credit note): fatura düzeltmesi faturayı değiştirmez, eksi tutarlı yeni kayıt açar [11].
    CREATE TABLE IF NOT EXISTS credit_notes (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_id UUID NOT NULL REFERENCES invoices(id),
      amount     NUMERIC(12,2) NOT NULL CHECK (amount < 0),
      reason     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Outbox: gönderilecek mesaj, para hareketiyle AYNI işlemde buraya yazılır,
    -- ayrı bir döngü RabbitMQ'ya gönderip sent_at'i doldurur [18].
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
