// openapi.yaml'daki REST uçlarının kodu.
// Rol kontrolünü gateway yapar (OPERATOR uçları); bu servis gateway'in arkasında çalışır.
const express = require('express');
const { pool } = require('./db');

const router = express.Router();

// Tüm servislerde aynı hata biçimi: { error: { code, message, correlationId } }
function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ['AVAILABLE', 'RESERVED', 'CHARGING', 'FAULTED'];
const TYPES = ['CCS2', 'TYPE2', 'CHADEMO'];

// ---------- Veritabanı satırlarını API biçimine çeviren yardımcılar ----------
function toTariff(row) {
  if (!row) return null;
  return {
    id: row.id,
    acPricePerKwh: Number(row.ac_price_per_kwh),
    dcPricePerKwh: Number(row.dc_price_per_kwh),
    idleFeePerMinute: Number(row.idle_fee_per_minute),
    idleGraceMinutes: row.idle_grace_minutes,
    currency: row.currency,
    priceSource: row.price_source,
    validFrom: row.valid_from,
  };
}

function toConnector(row) {
  return {
    id: row.id,
    stationId: row.station_id,
    code: row.code,
    type: row.type,
    powerKw: Number(row.power_kw),
    status: row.status,
  };
}

// Bir istasyonun geçerli tarifesi = en son başlayan tarife
async function currentTariff(stationId) {
  const r = await pool.query(
    'SELECT * FROM tariffs WHERE station_id = $1 ORDER BY valid_from DESC LIMIT 1',
    [stationId]
  );
  return toTariff(r.rows[0]);
}

// İstasyonu soketleri ve tarifesiyle birlikte okur
async function loadStation(stationId) {
  const st = await pool.query('SELECT * FROM stations WHERE id = $1', [stationId]);
  if (!st.rows[0]) return null;
  const s = st.rows[0];
  const conns = await pool.query('SELECT * FROM connectors WHERE station_id = $1 ORDER BY code', [stationId]);
  return {
    id: s.id,
    name: s.name,
    operator: s.operator,
    address: s.address,
    city: s.city,
    latitude: s.latitude,
    longitude: s.longitude,
    source: s.source,
    tariff: await currentTariff(s.id),
    connectors: conns.rows.map(toConnector),
  };
}

// :stationId / :connectorId UUID biçiminde değilse 400 dön
router.param('stationId', (req, res, next, id) =>
  UUID_RE.test(id) ? next() : sendError(req, res, 400, 'VALIDATION_ERROR', 'stationId geçerli bir UUID değil'));
router.param('connectorId', (req, res, next, id) =>
  UUID_RE.test(id) ? next() : sendError(req, res, 400, 'VALIDATION_ERROR', 'connectorId geçerli bir UUID değil'));

// ---------- İstasyonlar ----------

// GET /api/v1/stations?city=Bursa&status=AVAILABLE -> 200
// Yüzlerce istasyon olduğu için her istasyonu tek tek değil, 3 sorguda topluca okuruz.
router.get('/stations', async (req, res, next) => {
  try {
    const { status, city } = req.query;
    if (status && !STATUSES.includes(status)) {
      return sendError(req, res, 400, 'VALIDATION_ERROR', `status şunlardan biri olmalı: ${STATUSES.join(', ')}`);
    }
    // 1) İstasyonlar (filtreler: il ve "bu durumda soketi olan")
    const st = await pool.query(
      `SELECT * FROM stations s
       WHERE ($1::text IS NULL OR s.city = $1)
         AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM connectors c WHERE c.station_id = s.id AND c.status = $2))
       ORDER BY s.city, s.name`,
      [city || null, status || null]
    );
    const ids = st.rows.map((s) => s.id);
    // 2) Bu istasyonların soketleri
    const conns = await pool.query('SELECT * FROM connectors WHERE station_id = ANY($1) ORDER BY code', [ids]);
    // 3) Her istasyonun geçerli (en son) tarifesi
    const tariffs = await pool.query(
      `SELECT DISTINCT ON (station_id) * FROM tariffs
       WHERE station_id = ANY($1) ORDER BY station_id, valid_from DESC`,
      [ids]
    );
    const tariffOf = new Map(tariffs.rows.map((t) => [t.station_id, toTariff(t)]));
    res.json(st.rows.map((s) => ({
      id: s.id,
      name: s.name,
      operator: s.operator,
      address: s.address,
      city: s.city,
      latitude: s.latitude,
      longitude: s.longitude,
      source: s.source,
      tariff: tariffOf.get(s.id) || null,
      connectors: conns.rows.filter((c) => c.station_id === s.id).map(toConnector),
    })));
  } catch (err) { next(err); }
});

// GET /api/v1/cities -> 200: istasyonu olan iller ve istasyon sayıları (arayüzdeki il filtresi için)
router.get('/cities', async (req, res, next) => {
  try {
    const r = await pool.query(
      `SELECT city, count(*)::int AS "stationCount" FROM stations
       WHERE city IS NOT NULL GROUP BY city ORDER BY city`
    );
    res.json(r.rows);
  } catch (err) { next(err); }
});

// POST /api/v1/stations (OPERATOR) -> 201
router.post('/stations', async (req, res, next) => {
  try {
    const { name, operator, address, city, latitude, longitude } = req.body || {};
    if (!name || !address) return sendError(req, res, 400, 'VALIDATION_ERROR', 'name ve address zorunlu');
    const r = await pool.query(
      `INSERT INTO stations (name, operator, address, city, latitude, longitude, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'operatör paneli') RETURNING id`,
      [name, operator || null, address, city || null, latitude ?? null, longitude ?? null]
    );
    // Yeni istasyona varsayılan tarife (AC 0 / DC 0): operatör sonra fiyatı girer
    await pool.query(
      `INSERT INTO tariffs (station_id, ac_price_per_kwh, dc_price_per_kwh, price_source)
       VALUES ($1, 0, 0, 'operatör paneli')`,
      [r.rows[0].id]
    );
    res.status(201).json(await loadStation(r.rows[0].id));
  } catch (err) { next(err); }
});

// GET /api/v1/stations/:stationId -> 200 | 404
router.get('/stations/:stationId', async (req, res, next) => {
  try {
    const station = await loadStation(req.params.stationId);
    if (!station) return sendError(req, res, 404, 'NOT_FOUND', 'İstasyon bulunamadı');
    res.json(station);
  } catch (err) { next(err); }
});

// PUT /api/v1/stations/:stationId (OPERATOR) -> 200 | 404
router.put('/stations/:stationId', async (req, res, next) => {
  try {
    const { name, address, city, latitude, longitude } = req.body || {};
    if (!name || !address) return sendError(req, res, 400, 'VALIDATION_ERROR', 'name ve address zorunlu');
    const r = await pool.query(
      `UPDATE stations SET name = $2, address = $3, city = COALESCE($4, city),
         latitude = COALESCE($5, latitude), longitude = COALESCE($6, longitude)
       WHERE id = $1`,
      [req.params.stationId, name, address, city ?? null, latitude ?? null, longitude ?? null]
    );
    if (r.rowCount === 0) return sendError(req, res, 404, 'NOT_FOUND', 'İstasyon bulunamadı');
    res.json(await loadStation(req.params.stationId));
  } catch (err) { next(err); }
});

// POST /api/v1/stations/:stationId/connectors (OPERATOR) -> 201 | 404 | 409
router.post('/stations/:stationId/connectors', async (req, res, next) => {
  try {
    const { code, type, powerKw } = req.body || {};
    if (!code || !TYPES.includes(type) || !(Number(powerKw) >= 1)) {
      return sendError(req, res, 400, 'VALIDATION_ERROR', `code, type (${TYPES.join('/')}) ve powerKw (>= 1) zorunlu`);
    }
    const st = await pool.query('SELECT id FROM stations WHERE id = $1', [req.params.stationId]);
    if (!st.rows[0]) return sendError(req, res, 404, 'NOT_FOUND', 'İstasyon bulunamadı');
    const r = await pool.query(
      'INSERT INTO connectors (station_id, code, type, power_kw) VALUES ($1, $2, $3, $4) RETURNING *',
      [req.params.stationId, code, type, powerKw]
    );
    res.status(201).json(toConnector(r.rows[0]));
  } catch (err) {
    if (err.code === '23505') return sendError(req, res, 409, 'DUPLICATE_CODE', 'Bu istasyonda aynı kodlu soket var');
    next(err);
  }
});

// PUT /api/v1/stations/:stationId/tariff (OPERATOR) -> 200 | 404
// Eski tarifeyi değiştirmeyiz, yeni bir tarife satırı ekleriz. Süren oturumlar kendi
// tariffSnapshot kopyasını kullandığı için etkilenmez [11].
router.put('/stations/:stationId/tariff', async (req, res, next) => {
  try {
    const { acPricePerKwh, dcPricePerKwh, idleFeePerMinute = 0, idleGraceMinutes = 10 } = req.body || {};
    if (!(Number(acPricePerKwh) >= 0) || !(Number(dcPricePerKwh) >= 0) || !(Number(idleFeePerMinute) >= 0)
        || !(Number.isInteger(idleGraceMinutes) && idleGraceMinutes >= 0)) {
      return sendError(req, res, 400, 'VALIDATION_ERROR',
        'acPricePerKwh, dcPricePerKwh, idleFeePerMinute >= 0 ve idleGraceMinutes tam sayı olmalı');
    }
    const st = await pool.query('SELECT id FROM stations WHERE id = $1', [req.params.stationId]);
    if (!st.rows[0]) return sendError(req, res, 404, 'NOT_FOUND', 'İstasyon bulunamadı');
    const r = await pool.query(
      `INSERT INTO tariffs (station_id, ac_price_per_kwh, dc_price_per_kwh,
                            idle_fee_per_minute, idle_grace_minutes, price_source)
       VALUES ($1, $2, $3, $4, $5, 'operatör paneli') RETURNING *`,
      [req.params.stationId, acPricePerKwh, dcPricePerKwh, idleFeePerMinute, idleGraceMinutes]
    );
    res.json(toTariff(r.rows[0]));
  } catch (err) { next(err); }
});

// ---------- Soketler ----------

// GET /api/v1/connectors/:connectorId -> 200 | 404
// session-service oturum başlarken bu ucu çağırıp tarifenin kopyasını alır.
router.get('/connectors/:connectorId', async (req, res, next) => {
  try {
    const r = await pool.query('SELECT * FROM connectors WHERE id = $1', [req.params.connectorId]);
    if (!r.rows[0]) return sendError(req, res, 404, 'NOT_FOUND', 'Soket bulunamadı');
    const c = r.rows[0];
    const tariff = await currentTariff(c.station_id);
    // Bu soketin tipine göre geçerli fiyat: Type 2 = AC, CCS2/CHAdeMO = DC
    const pricePerKwh = c.type === 'TYPE2' ? tariff.acPricePerKwh : tariff.dcPricePerKwh;
    res.json({ ...toConnector(c), tariff: { ...tariff, pricePerKwh } });
  } catch (err) { next(err); }
});

// PATCH /api/v1/connectors/:connectorId/status (OPERATOR) -> 200 | 404 | 409
// Operatör sadece AVAILABLE <-> FAULTED geçişi yapabilir (bakım / arıza) [7].
router.patch('/connectors/:connectorId/status', async (req, res, next) => {
  try {
    const { status } = req.body || {};
    if (!['AVAILABLE', 'FAULTED'].includes(status)) {
      return sendError(req, res, 400, 'VALIDATION_ERROR', 'status AVAILABLE veya FAULTED olmalı');
    }
    // Koşullu UPDATE: kontrol ve değişiklik tek sorguda, araya Saga'nın ayırması giremez
    const r = await pool.query(
      `UPDATE connectors SET status = $2
       WHERE id = $1 AND status NOT IN ('RESERVED', 'CHARGING') RETURNING *`,
      [req.params.connectorId, status]
    );
    if (r.rows[0]) return res.json(toConnector(r.rows[0]));
    const exists = await pool.query('SELECT 1 FROM connectors WHERE id = $1', [req.params.connectorId]);
    if (!exists.rows[0]) return sendError(req, res, 404, 'NOT_FOUND', 'Soket bulunamadı');
    sendError(req, res, 409, 'CONNECTOR_IN_USE', 'Soket şu an bir oturumda, durumu değiştirilemez');
  } catch (err) { next(err); }
});

module.exports = { router, sendError };
