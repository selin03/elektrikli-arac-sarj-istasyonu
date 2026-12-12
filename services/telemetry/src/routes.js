// openapi.yaml'daki REST uçlarının kodu. Rol kontrolünü gateway yapar (OPERATOR);
// session-service bu uçları iç ağdan çağırır.
const express = require('express');
const { pool } = require('./db');

const router = express.Router();

function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.param('sessionId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'sessionId geçerli bir UUID olmalı');
  next();
});

// GET /telemetry/sessions/:id/energy
// Enerji = en büyük seqNo'lu ölçüm - ilk (en küçük seqNo'lu) ölçüm [3], [6].
// Değerler kümülatif olduğu için aradaki kayıp bir ölçüm sonucu değiştirmez.
router.get('/telemetry/sessions/:sessionId/energy', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         (SELECT meter_wh FROM meter_readings WHERE session_id = $1 ORDER BY seq_no ASC  LIMIT 1) AS first_wh,
         (SELECT meter_wh FROM meter_readings WHERE session_id = $1 ORDER BY seq_no DESC LIMIT 1) AS last_wh,
         MAX(seq_no) AS last_seq, COUNT(*) AS cnt, MAX(timestamp) AS last_at
       FROM meter_readings WHERE session_id = $1`,
      [req.params.sessionId],
    );
    const r = rows[0];
    if (Number(r.cnt) === 0) return sendError(req, res, 404, 'NOT_FOUND', 'Bu oturum için ölçüm yok');
    const first = Number(r.first_wh);
    const last = Number(r.last_wh);
    res.json({
      sessionId: req.params.sessionId,
      firstMeterWh: first,
      lastMeterWh: last,
      lastSeqNo: r.last_seq,
      readingCount: Number(r.cnt), // lastSeqNo'dan küçükse arada kayıp ölçüm var
      energyKwh: Number(((last - first) / 1000).toFixed(3)),
      lastReadingAt: r.last_at,
    });
  } catch (err) { next(err); }
});

// GET /telemetry/sessions/:id/readings: tüm ölçümler, seqNo sırasıyla (v2 zaman çizelgesi)
router.get('/telemetry/sessions/:sessionId/readings', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM meter_readings WHERE session_id = $1 ORDER BY seq_no', [req.params.sessionId],
    );
    if (!rows.length) return sendError(req, res, 404, 'NOT_FOUND', 'Bu oturum için ölçüm yok');
    res.json(rows.map((m) => ({
      sessionId: m.session_id,
      seqNo: m.seq_no,
      meterWh: Number(m.meter_wh),
      powerKw: m.power_kw == null ? null : Number(m.power_kw),
      offline: m.offline,
      timestamp: m.timestamp,
      receivedAt: m.received_at,
    })));
  } catch (err) { next(err); }
});

module.exports = { router, sendError };
