// calculate-invoice: serverless fonksiyonun HTTP kabuğu.
// Tek iş: POST /calculate isteğini doğrula, calc.js'e ver, sonucu döndür.
const express = require('express');
const { calculate } = require('./calc');

const app = express();
app.use(express.json());

const REASONS = ['DRIVER_STOP', 'OUT_OF_CREDIT', 'POWER_OUTAGE', 'CABLE_UNPLUGGED', 'CONNECTOR_FAULT', 'HEARTBEAT_TIMEOUT'];

// Tüm servislerdeki gibi tek tip hata biçimi
function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.headers['x-correlation-id'] || null } });
}

app.post('/calculate', (req, res) => {
  const { energyWh, idleMinutes = 0, stopReason, tariff } = req.body || {};
  if (!Number.isInteger(energyWh) || energyWh < 0) return sendError(req, res, 400, 'VALIDATION_ERROR', 'energyWh 0 veya pozitif tam sayı olmalı');
  if (!(Number(idleMinutes) >= 0)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'idleMinutes negatif olamaz');
  if (!REASONS.includes(stopReason)) return sendError(req, res, 400, 'VALIDATION_ERROR', `stopReason şunlardan biri olmalı: ${REASONS.join(', ')}`);
  if (!tariff || !(Number(tariff.pricePerKwh) >= 0)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'tariff.pricePerKwh zorunlu');

  const result = calculate({ energyWh, idleMinutes: Number(idleMinutes), stopReason, tariff });
  console.log(JSON.stringify({ service: 'calculate-invoice', correlationId: req.headers['x-correlation-id'], stopReason, energyWh, total: result.total }));
  res.json(result);
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

// Bozuk JSON gövdesi -> 400
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return sendError(req, res, 400, 'VALIDATION_ERROR', 'Gövde geçerli JSON değil');
  sendError(req, res, 500, 'INTERNAL_ERROR', 'Beklenmeyen bir hata oluştu');
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(JSON.stringify({ service: 'calculate-invoice', msg: `listening on ${PORT}` })));
