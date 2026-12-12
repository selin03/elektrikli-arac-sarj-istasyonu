// openapi.yaml'daki REST uçlarının kodu.
// Rol kontrolünü gateway yapar; kullanıcıyı gateway'in eklediği X-User-Id / X-User-Role başlıklarından tanırız.
const express = require('express');
const { pool } = require('./db');

const router = express.Router();

// Tüm servislerde aynı hata biçimi: { error: { code, message, correlationId } }
function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- Veritabanı satırlarını API biçimine çeviren yardımcılar ----------
function toWallet(row) {
  return {
    userId: row.user_id,
    balance: Number(row.balance),
    heldAmount: Number(row.held_amount),
    debt: Number(row.debt),
    currency: 'TRY',
  };
}

function toTransaction(row) {
  return {
    id: row.id,
    type: row.type,
    amount: Number(row.amount),
    sessionId: row.session_id,
    createdAt: row.created_at,
  };
}

function toInvoice(row, creditNotes = []) {
  return {
    id: row.id,
    invoiceNo: row.invoice_no,
    sessionId: row.session_id,
    userId: row.user_id,
    status: row.status,
    stopReason: row.stop_reason,
    energyKwh: Number(row.energy_kwh),
    lines: row.lines,
    total: Number(row.total),
    holdAmount: Number(row.hold_amount),
    refundedAmount: Number(row.refunded_amount),
    currency: row.currency,
    note: row.note,
    creditNotes: creditNotes.map((c) => ({
      id: c.id, amount: Number(c.amount), reason: c.reason, createdAt: c.created_at,
    })),
    issuedAt: row.issued_at,
  };
}

// Cüzdan yoksa 0 bakiyeyle oluştur (ilk kez gelen sürücü için). Varsa dokunmaz.
async function ensureWallet(client, userId) {
  await client.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
}

// ---------- Cüzdan ----------

// GET /wallet: kendi cüzdanını gör
router.get('/wallet', async (req, res, next) => {
  try {
    const userId = req.headers['x-user-id'];
    await ensureWallet(pool, userId);
    const { rows } = await pool.query('SELECT * FROM wallets WHERE user_id = $1', [userId]);
    res.json(toWallet(rows[0]));
  } catch (err) { next(err); }
});

// Elektronik para sınırı (kimliği doğrulanmamış müşteri, yeniden yüklenebilen ürün):
// bir ay içindeki toplam yükleme ve bakiye 5.500 TL'yi geçemez.
// Kaynak: MASAK Genel Tebliği değişikliği, Resmî Gazete 23.09.2026, sayı 33379.
// Eşik değişirse kod değil ayar değişir (EMONEY_LIMIT_TL).
const EMONEY_LIMIT = Number(process.env.EMONEY_LIMIT_TL || 5500);

// POST /wallet/top-up: simüle bakiye yükle (gerçek ödeme yok; bkz. analiz.md 1.6)
router.post('/wallet/top-up', async (req, res, next) => {
  const amount = Number(req.body && req.body.amount);
  if (!(amount > 0) || Math.round(amount * 100) !== amount * 100) {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'amount pozitif ve en fazla 2 ondalıklı olmalı');
  }
  const userId = req.headers['x-user-id'];
  const client = await pool.connect();
  try {
    // Bakiye artışı ve hareket kaydı aynı işlemde: ya ikisi de olur ya hiçbiri
    await client.query('BEGIN');
    await ensureWallet(client, userId);
    // FOR UPDATE: aynı anda iki yükleme gelirse ikincisi birincinin bitmesini bekler (sınır aşılamasın)
    const w = await client.query('SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE', [userId]);
    const m = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total FROM wallet_transactions
       WHERE user_id = $1 AND type = 'TOP_UP' AND created_at >= date_trunc('month', now())`,
      [userId],
    );
    const monthTotal = Number(m.rows[0].total);
    const balance = Number(w.rows[0].balance);
    if (monthTotal + amount > EMONEY_LIMIT || balance + amount > EMONEY_LIMIT) {
      await client.query('ROLLBACK');
      const room = Math.max(0, Math.min(EMONEY_LIMIT - monthTotal, EMONEY_LIMIT - balance));
      return sendError(req, res, 400, 'EMONEY_LIMIT_EXCEEDED',
        `Aylık yükleme ve bakiye sınırı ${EMONEY_LIMIT} TL (MASAK). En fazla ${room.toFixed(2)} TL yükleyebilirsiniz.`);
    }
    const { rows } = await client.query(
      'UPDATE wallets SET balance = balance + $2, updated_at = now() WHERE user_id = $1 RETURNING *',
      [userId, amount],
    );
    await client.query(
      "INSERT INTO wallet_transactions (user_id, type, amount) VALUES ($1, 'TOP_UP', $2)",
      [userId, amount],
    );
    await client.query('COMMIT');
    res.json(toWallet(rows[0]));
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// GET /wallet/transactions: hareket dökümü, en yeni önce
router.get('/wallet/transactions', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM wallet_transactions WHERE user_id = $1 ORDER BY created_at DESC',
      [req.headers['x-user-id']],
    );
    res.json(rows.map(toTransaction));
  } catch (err) { next(err); }
});

// ---------- Faturalar ----------

// GET /invoices?sessionId=: DRIVER sadece kendi faturalarını, OPERATOR tümünü görür
router.get('/invoices', async (req, res, next) => {
  const { sessionId } = req.query;
  if (sessionId && !UUID_RE.test(sessionId)) {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'sessionId geçerli bir UUID olmalı');
  }
  const where = [];
  const params = [];
  if (req.headers['x-user-role'] !== 'OPERATOR') {
    params.push(req.headers['x-user-id']);
    where.push(`user_id = $${params.length}`);
  }
  if (sessionId) {
    params.push(sessionId);
    where.push(`session_id = $${params.length}`);
  }
  try {
    const { rows } = await pool.query(
      `SELECT * FROM invoices ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY issued_at DESC`,
      params,
    );
    // Alacak kayıtlarını tek sorguda çek (her fatura için ayrı sorgu atmamak için)
    const ids = rows.map((r) => r.id);
    const cn = ids.length
      ? (await pool.query('SELECT * FROM credit_notes WHERE invoice_id = ANY($1) ORDER BY created_at', [ids])).rows
      : [];
    res.json(rows.map((r) => toInvoice(r, cn.filter((c) => c.invoice_id === r.id))));
  } catch (err) { next(err); }
});

// GET /invoices/:id: fatura detayı. Başkasının faturası sürücüye 404 görünür (varlığı da sızmasın).
router.get('/invoices/:id', async (req, res, next) => {
  if (!UUID_RE.test(req.params.id)) {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'invoiceId geçerli bir UUID olmalı');
  }
  try {
    const { rows } = await pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id]);
    const inv = rows[0];
    if (!inv || (req.headers['x-user-role'] !== 'OPERATOR' && inv.user_id !== req.headers['x-user-id'])) {
      return sendError(req, res, 404, 'NOT_FOUND', 'Fatura bulunamadı');
    }
    const cn = await pool.query('SELECT * FROM credit_notes WHERE invoice_id = $1 ORDER BY created_at', [inv.id]);
    res.json(toInvoice(inv, cn.rows));
  } catch (err) { next(err); }
});

module.exports = { router, sendError, UUID_RE };
