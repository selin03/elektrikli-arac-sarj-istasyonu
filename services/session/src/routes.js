// openapi.yaml'daki REST uçlarının kodu.
// Rol kontrolünü gateway yapar; kullanıcıyı gateway'in eklediği X-User-Id / X-User-Role başlıklarından tanırız.
const express = require('express');
const { pool } = require('./db');
const { addToOutbox, addStep } = require('./saga');

const router = express.Router();

// Tüm servislerde aynı hata biçimi: { error: { code, message, correlationId } }
function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATION_URL = process.env.STATION_URL || 'http://station-service:3002';

// Ön provizyon için tahmini enerji: ZES'in resmi misafir provizyonundan türetildi
// (1.125 TL / 16,49 TL/kWh ≈ 68 kWh) [29]. Tahmini tutar modeli: Spirii, Visa, Mastercard [15], [30], [31].
const HOLD_ESTIMATE_KWH = Number(process.env.HOLD_ESTIMATE_KWH || 68);
const round2 = (x) => Math.round(x * 100) / 100;

// ---------- POST /sessions: şarj oturumu başlat (Saga'nın başlangıcı) ----------
// Saga arka planda yürür; istek hemen 202 ile döner, arayüz durumu GET ile takip eder.
router.post('/sessions', async (req, res, next) => {
  const { connectorId } = req.body || {};
  if (!connectorId || !UUID_RE.test(connectorId)) {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'connectorId geçerli bir UUID olmalı');
  }
  const userId = req.headers['x-user-id'];

  // 1) Soketi ve geçerli tarifeyi station-service'ten al (senkron REST, analiz.md 4)
  let connector;
  try {
    const r = await fetch(`${STATION_URL}/api/v1/connectors/${connectorId}`, {
      headers: { 'X-Correlation-Id': req.correlationId },
      signal: AbortSignal.timeout(5000),
    });
    if (r.status === 404) return sendError(req, res, 404, 'NOT_FOUND', 'Soket bulunamadı');
    if (!r.ok) throw new Error(`station-service ${r.status}`);
    connector = await r.json();
  } catch (err) { return next(err); }

  // Hızlı ön kontrol; asıl kilidi station-service RESERVED yaparken koyar (semantik kilit [19])
  if (connector.status !== 'AVAILABLE') {
    return sendError(req, res, 409, 'CONNECTOR_NOT_AVAILABLE', `Soket şu anda ${connector.status}`);
  }

  // 2) Tarifenin fotoğrafı [11] ve ön provizyon tutarı
  const t = connector.tariff;
  const tariffSnapshot = {
    pricePerKwh: t.pricePerKwh,
    idleFeePerMinute: t.idleFeePerMinute,
    idleGraceMinutes: t.idleGraceMinutes,
    currency: t.currency,
  };
  const holdAmount = round2(HOLD_ESTIMATE_KWH * t.pricePerKwh);

  // 3) Oturumu aç + ilk Saga komutunu (station.reserve) aynı işlemde outbox'a yaz
  const client = await pool.connect();
  client.correlationId = req.correlationId;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO sessions (user_id, station_id, connector_id, power_kw, status, tariff_snapshot, hold_amount)
       VALUES ($1, $2, $3, $4, 'CREATED', $5, $6) RETURNING *`,
      [userId, connector.stationId, connectorId, connector.powerKw, tariffSnapshot, holdAmount],
    );
    const s = rows[0];
    await addToOutbox(client, 'station.reserve', { sessionId: s.id, connectorId }, req.correlationId);
    await client.query('COMMIT');
    res.status(202).location(`/api/v1/sessions/${s.id}`).json(toSessionV1(s, []));
  } catch (err) {
    await client.query('ROLLBACK');
    // one_active_session_per_user indeksi: sürücünün zaten süren bir oturumu var
    if (err.code === '23505') return sendError(req, res, 409, 'ACTIVE_SESSION_EXISTS', 'Zaten süren bir şarj oturumunuz var');
    next(err);
  } finally {
    client.release();
  }
});

// ---------- Şarj sürerken komutlar ----------

// Oturumu kilitle, sahiplik ve durumu kontrol et, work'ü uygula. Hata durumlarında uygun HTTP cevabını döner.
async function command(req, res, next, { ownerOnly, work }) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'sessionId geçerli bir UUID olmalı');
  const client = await pool.connect();
  client.correlationId = req.correlationId;
  try {
    await client.query('BEGIN');
    const s = (await client.query('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!s) { await client.query('ROLLBACK'); return sendError(req, res, 404, 'NOT_FOUND', 'Oturum bulunamadı'); }
    if (ownerOnly && s.user_id !== req.headers['x-user-id']) {
      await client.query('ROLLBACK');
      return sendError(req, res, 403, 'FORBIDDEN', 'Bu oturum size ait değil');
    }
    if (s.status !== 'CHARGING') {
      await client.query('ROLLBACK');
      return sendError(req, res, 409, 'SESSION_NOT_CHARGING', `Oturum şarj durumunda değil (${s.status})`);
    }
    const updated = await work(client, s);
    await client.query('COMMIT');
    res.status(202).json(updated);
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
}

// POST /sessions/:id/stop: sürücü şarjı durdurur -> STOPPING; cihaz onaylayınca COMPLETED (UC4)
router.post('/sessions/:id/stop', (req, res, next) => command(req, res, next, {
  ownerOnly: true,
  work: async (client, s) => {
    const { rows } = await client.query(
      "UPDATE sessions SET status = 'STOPPING', stop_reason = 'DRIVER_STOP' WHERE id = $1 RETURNING *", [s.id],
    );
    await addToOutbox(client, 'charger.stop', { sessionId: s.id, connectorId: s.connector_id, reason: 'DRIVER_STOP' }, req.correlationId);
    return toSessionV1(rows[0], []);
  },
}));

// POST /sessions/:id/interrupt (OPERATOR, demo): simülatöre kesinti komutu gönderir.
// Simülatör gerçek bir cihaz gibi charging.interrupted üretir; HEARTBEAT_TIMEOUT'ta ölçüm göndermeyi keser.
const INTERRUPT_REASONS = ['POWER_OUTAGE', 'CABLE_UNPLUGGED', 'CONNECTOR_FAULT', 'HEARTBEAT_TIMEOUT'];
router.post('/sessions/:id/interrupt', (req, res, next) => {
  const { reason } = req.body || {};
  if (!INTERRUPT_REASONS.includes(reason)) {
    return sendError(req, res, 400, 'VALIDATION_ERROR', `reason şunlardan biri olmalı: ${INTERRUPT_REASONS.join(', ')}`);
  }
  return command(req, res, next, {
    ownerOnly: false,
    work: async (client, s) => {
      await addToOutbox(client, 'charger.interrupt', { sessionId: s.id, connectorId: s.connector_id, reason }, req.correlationId);
      return { sessionId: s.id, reason, message: 'Kesinti komutu simülatöre gönderildi' };
    },
  });
});

// ---------- Okuma uçları (v1 ve v2) ----------

const STATUSES = ['CREATED', 'CONNECTOR_RESERVED', 'AUTHORIZED', 'CHARGING', 'STOPPING', 'COMPLETED',
  'INTERRUPTED', 'BILLING', 'BILLED', 'CANCELLED', 'PAYMENT_FAILED'];
const TELEMETRY_URL = process.env.TELEMETRY_URL || 'http://telemetry-service:3005';

async function stepsOf(ids) {
  if (!ids.length) return [];
  return (await pool.query('SELECT * FROM saga_steps WHERE session_id = ANY($1) ORDER BY id', [ids])).rows;
}

// GET /sessions?status=: DRIVER kendi oturumlarını, OPERATOR tümünü görür (en yeni önce)
router.get('/sessions', async (req, res, next) => {
  const { status } = req.query;
  if (status && !STATUSES.includes(status)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'Geçersiz status');
  const where = [];
  const params = [];
  if (req.headers['x-user-role'] !== 'OPERATOR') { params.push(req.headers['x-user-id']); where.push(`user_id = $${params.length}`); }
  if (status) { params.push(status); where.push(`status = $${params.length}`); }
  try {
    const { rows } = await pool.query(
      `SELECT * FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC`, params,
    );
    const steps = await stepsOf(rows.map((s) => s.id)); // tek sorgu (N+1 yok)
    res.json(rows.map((s) => toSessionV1(s, steps.filter((x) => x.session_id === s.id))));
  } catch (err) { next(err); }
});

// Tek oturumu oku; başkasının oturumu -> 403 (OpenAPI: Forbidden "başkasının oturumu")
async function loadOne(req, res) {
  const { id } = req.params;
  if (!UUID_RE.test(id)) { sendError(req, res, 400, 'VALIDATION_ERROR', 'sessionId geçerli bir UUID olmalı'); return null; }
  const s = (await pool.query('SELECT * FROM sessions WHERE id = $1', [id])).rows[0];
  if (!s) { sendError(req, res, 404, 'NOT_FOUND', 'Oturum bulunamadı'); return null; }
  if (req.headers['x-user-role'] !== 'OPERATOR' && s.user_id !== req.headers['x-user-id']) {
    sendError(req, res, 403, 'FORBIDDEN', 'Bu oturum size ait değil'); return null;
  }
  return { s, steps: await stepsOf([s.id]) };
}

// GET /api/v1/sessions/:id -> kısa özet: kWh + tutar
router.get('/sessions/:id', async (req, res, next) => {
  try {
    const one = await loadOne(req, res);
    if (one) res.json(toSessionV1(one.s, one.steps));
  } catch (err) { next(err); }
});

// GET /api/v2/sessions/:id -> v1 + tarife fotoğrafı + maliyet kırılımı + ölçüm zaman çizelgesi.
// v1 istemcileri bozulmaz; yeni alanlar sadece v2'de (geriye uyumlu versiyonlama).
const routerV2 = express.Router();
routerV2.get('/sessions/:id', async (req, res, next) => {
  try {
    const one = await loadOne(req, res);
    if (!one) return;
    const { s, steps } = one;

    // Ölçüm zaman çizelgesi telemetry-service'ten; ulaşılamazsa boş liste (oturum yine görüntülenir)
    let meterTimeline = [];
    try {
      const r = await fetch(`${TELEMETRY_URL}/api/v1/telemetry/sessions/${s.id}/readings`, {
        headers: { 'X-Correlation-Id': req.correlationId, 'X-User-Role': 'OPERATOR' },
        signal: AbortSignal.timeout(3000),
      });
      if (r.ok) meterTimeline = (await r.json()).map((m) => ({
        seqNo: m.seqNo, meterWh: m.meterWh, timestamp: m.timestamp,
        offline: m.offline, receivedAt: m.receivedAt, // geç gelen (kesinti sonrası) ölçümü göstermek için
      }));
    } catch (err) { /* boş liste */ }

    // Maliyet kırılımı: billing'in kestiği faturanın satırlarından
    let costBreakdown = null;
    if (s.invoice) {
      const lines = s.invoice.lines || [];
      const line = (type) => lines.find((l) => l.type === type);
      costBreakdown = {
        energyKwh: s.invoice.energyKwh,
        energyCost: line('ENERGY') ? line('ENERGY').amount : 0,
        idleMinutes: line('IDLE') ? line('IDLE').quantity : 0,
        idleCost: line('IDLE') ? line('IDLE').amount : 0,
        total: s.invoice.total,
        holdAmount: Number(s.hold_amount),
        refundedAmount: s.invoice.refundedAmount,
        note: s.invoice.note || null,
      };
    }
    res.json({ ...toSessionV1(s, steps), tariffSnapshot: s.tariff_snapshot, costBreakdown, meterTimeline });
  } catch (err) { next(err); }
});

// ---------- Veritabanı satırını API biçimine çevir (v1) ----------
function toSessionV1(s, steps) {
  const energyWh = s.last_meter_wh != null && s.start_meter_wh != null ? s.last_meter_wh - s.start_meter_wh : 0;
  return {
    id: s.id,
    userId: s.user_id,
    stationId: s.station_id,
    connectorId: s.connector_id,
    status: s.status,
    stopReason: s.stop_reason,
    failureReason: s.failure_reason,
    sagaSteps: steps.map((x) => ({ step: x.step, result: x.result, message: x.message, at: x.at })),
    energyKwh: Number((energyWh / 1000).toFixed(3)),
    amount: s.invoice ? s.invoice.total : null,
    refundedAmount: s.invoice ? s.invoice.refundedAmount : null,
    startedAt: s.started_at,
    endedAt: s.ended_at,
    createdAt: s.created_at,
  };
}

module.exports = { router, routerV2, sendError, UUID_RE, toSessionV1 };
