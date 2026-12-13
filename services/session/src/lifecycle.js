// Şarj sürerken ve bittikten sonra: ölçümler, durdurma, kesinti, heartbeat ve faturalamayı başlatma.
//
// Bitiş yolları (analiz.md UC4, UC5):
//   Sürücü durdurur / bakiye biter  -> STOPPING -> charging.stopped     -> COMPLETED   ┐
//   charging.interrupted (cihaz)    -> INTERRUPTED                                     ├─ 10 sn geç ölçüm beklemesi
//   30 sn ölçüm yok (heartbeat)     -> INTERRUPTED (HEARTBEAT_TIMEOUT)                 ┘   -> BILLING -> billing.capture
const { pool } = require('./db');
const { addToOutbox, addStep, handle, setStatus, compensateStart, log } = require('./saga');

const TELEMETRY_URL = process.env.TELEMETRY_URL || 'http://telemetry-service:3005';
const HEARTBEAT_TIMEOUT_S = 30; // OCPP bağlantı kaybı karşılığı [5], [7]
const LATE_READING_WAIT_S = 10; // geç gelen ölçümler için bekleme [2], [6]
const START_TIMEOUT_S = 30;     // simülatör şarjı bu sürede başlatmazsa "cihaz yanıt vermedi" (UC3 telafi)
const CREDIT_STOP_RATIO = 0.95; // tüketim provizyonun %95'ine ulaşınca OUT_OF_CREDIT [5] (varsayım: 5 sn'lik ölçüm aralığı için pay)

// Kesinti nedenleri: istasyon kaynaklı arızada soket FAULTED olur, operatör onarınca açar [7]
const FAULT_REASONS = ['CONNECTOR_FAULT'];

// ---------- energy.meter: canlı ölçüm ----------
// Değerler kümülatif; sırayı seqNo belirler. Eski (küçük seqNo) ölçüm yenisini ezemez [2], [3], [6].
// INTERRUPTED / COMPLETED durumunda da kabul edilir: 10 sn'lik beklemede geç gelen ölçümler sayılır.
async function onMeter(msg) {
  await handle(msg, ['CHARGING', 'STOPPING', 'INTERRUPTED', 'COMPLETED'], async (client, s) => {
    const first = s.start_meter_wh == null;
    const newer = s.last_seq_no == null || msg.seqNo > s.last_seq_no;
    if (!newer && !first) return;
    await client.query(
      `UPDATE sessions SET
         start_meter_wh = COALESCE(start_meter_wh, $2),
         last_meter_wh  = CASE WHEN $4 THEN $2 ELSE last_meter_wh END,
         last_seq_no    = CASE WHEN $4 THEN $3 ELSE last_seq_no END,
         last_meter_at  = CASE WHEN status IN ('CHARGING','STOPPING') THEN now() ELSE last_meter_at END
       WHERE id = $1`,
      [s.id, msg.meterWh, msg.seqNo, newer],
    );

    // Bakiye (provizyon) bitmek üzereyse sistem şarjı durdurur: OUT_OF_CREDIT (OCPP LocalOutOfCredit) [5]
    if (s.status === 'CHARGING' && newer) {
      const startWh = first ? msg.meterWh : Number(s.start_meter_wh);
      const cost = ((msg.meterWh - startWh) / 1000) * s.tariff_snapshot.pricePerKwh;
      if (cost >= CREDIT_STOP_RATIO * Number(s.hold_amount)) {
        await setStatus(client, s.id, 'STOPPING', { stop_reason: 'OUT_OF_CREDIT' });
        await addToOutbox(client, 'charger.stop', { sessionId: s.id, connectorId: s.connector_id, reason: 'OUT_OF_CREDIT' }, msg.correlationId);
      }
    }
  });
}

// ---------- charging.stopped: cihaz durdurma komutunu uyguladı ----------
async function onStopped(msg) {
  await handle(msg, ['STOPPING', 'CHARGING'], async (client, s) => {
    await setStatus(client, s.id, 'COMPLETED', {
      stop_reason: s.stop_reason || msg.reason || 'DRIVER_STOP',
      idle_minutes: Number(msg.idleMinutes) || 0, // şarj bittikten sonra araç sokette kaldığı süre (simüle)
      ended_at: new Date(),
    });
  });
}

// ---------- charging.interrupted: cihaz kesinti bildirdi ----------
async function onInterrupted(msg) {
  await handle(msg, ['CHARGING', 'STOPPING'], async (client, s) => {
    await interrupt(client, s, msg.reason, msg.correlationId);
  });
}

// Oturumu INTERRUPTED yap ve soketi hemen serbest bırak (arızaysa FAULTED) — UC5 adım 1.
// İstasyon/sistem kaynaklı kesintide işgaliye alınmaz; bekleme süresi 0 (calculate-invoice kuralı).
async function interrupt(client, s, reason, correlationId) {
  await setStatus(client, s.id, 'INTERRUPTED', { stop_reason: reason, ended_at: new Date(), idle_minutes: 0 });
  await addToOutbox(client, 'station.release',
    { sessionId: s.id, connectorId: s.connector_id, faulted: FAULT_REASONS.includes(reason) }, correlationId);
  // Heartbeat kesildiğinde cihaz gerçekten kapalı olmayabilir (ör. ağ geçici koptu). Oturumu kapattığımız için
  // cihaza da durdurma komutu göndeririz (OCPP RemoteStopTransaction karşılığı); cihaz kapalıysa komut etkisizdir.
  // Böylece faturalanmış bir oturum için cihazın enerji vermeye devam etmesi engellenir.
  if (reason === 'HEARTBEAT_TIMEOUT') {
    await addToOutbox(client, 'charger.stop', { sessionId: s.id, connectorId: s.connector_id, reason }, correlationId);
  }
}

// ---------- Faturalamayı başlat ----------
// Enerjiyi telemetry-service kesinleştirir (en büyük seqNo - ilk ölçüm) [3], [6]; ulaşılamazsa
// session'ın kendi izlediği aynı kuralla hesaplanan değer kullanılır.
async function finalEnergyWh(s, correlationId) {
  try {
    const r = await fetch(`${TELEMETRY_URL}/api/v1/telemetry/sessions/${s.id}/energy`, {
      headers: { 'X-Correlation-Id': correlationId || '', 'X-User-Role': 'OPERATOR' },
      signal: AbortSignal.timeout(3000),
    });
    if (r.ok) {
      const e = await r.json();
      return { energyWh: e.lastMeterWh - e.firstMeterWh, source: 'telemetry' };
    }
  } catch (err) { /* aşağıdaki yedek hesaba düş */ }
  const own = s.last_meter_wh != null ? Number(s.last_meter_wh) - Number(s.start_meter_wh) : 0;
  return { energyWh: own, source: 'session' };
}

async function startBilling(s) {
  const correlationId = `session-${s.id}`;
  const { energyWh, source } = await finalEnergyWh(s, correlationId); // HTTP, işlemin DIŞINDA
  const client = await pool.connect();
  client.correlationId = correlationId;
  try {
    await client.query('BEGIN');
    // Bu arada başka bir tur aynı oturumu almış olabilir: durumu kilitleyip tekrar kontrol et
    const cur = (await client.query('SELECT status FROM sessions WHERE id = $1 FOR UPDATE', [s.id])).rows[0];
    if (!['COMPLETED', 'INTERRUPTED'].includes(cur.status)) { await client.query('ROLLBACK'); return; }

    await setStatus(client, s.id, 'BILLING');
    await addToOutbox(client, 'billing.capture', {
      sessionId: s.id,
      userId: s.user_id,
      energyWh,
      idleMinutes: Number(s.idle_minutes),
      stopReason: s.stop_reason,
      tariffSnapshot: s.tariff_snapshot,
    }, correlationId);
    // Normal bitişte soket şimdi serbest kalır (kesintide zaten bırakıldı)
    if (s.status === 'COMPLETED') {
      await addToOutbox(client, 'station.release', { sessionId: s.id, connectorId: s.connector_id, faulted: false }, correlationId);
    }
    await client.query('COMMIT');
    log({ correlationId, msg: 'faturalama başlatıldı', sessionId: s.id, energyWh, energySource: source });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Zaman tabanlı kontroller (her 5 sn) ----------
// Zamanlayıcılar bellekte değil veritabanındaki zamanlara göre çalışır: servis yeniden başlasa da kaldığı yerden devam eder.
async function tick() {
  // 1) Şarj başlamadı: cihaz 30 sn'de yanıt vermediyse önceki adımları geri al (UC3 telafi)
  const stuck = await pool.query(
    `SELECT id FROM sessions WHERE status = 'AUTHORIZED' AND created_at < now() - interval '${START_TIMEOUT_S + 15} seconds'`,
  );
  for (const { id } of stuck.rows) {
    await withSession(id, ['AUTHORIZED'], (client, s) => compensateStart(client, s, 'START_TIMEOUT', `session-${id}`));
  }

  // 2) Heartbeat: 30 sn ölçüm gelmediyse HEARTBEAT_TIMEOUT kesintisi [5], [7]
  const silent = await pool.query(
    `SELECT id FROM sessions WHERE status IN ('CHARGING','STOPPING') AND last_meter_at < now() - interval '${HEARTBEAT_TIMEOUT_S} seconds'`,
  );
  for (const { id } of silent.rows) {
    await withSession(id, ['CHARGING', 'STOPPING'], (client, s) => interrupt(client, s, 'HEARTBEAT_TIMEOUT', `session-${id}`));
  }

  // 3) Bitmiş oturumlar: 10 sn geç ölçüm beklemesi dolduysa faturalamayı başlat [2], [6]
  const done = await pool.query(
    `SELECT * FROM sessions WHERE status IN ('COMPLETED','INTERRUPTED') AND ended_at < now() - interval '${LATE_READING_WAIT_S} seconds'`,
  );
  for (const s of done.rows) await startBilling(s);
}

// Mesaj olmadan (zamanlayıcıdan) oturum üzerinde iş yap: kilitle, durumu kontrol et, uygula.
async function withSession(id, expected, work) {
  const client = await pool.connect();
  client.correlationId = `session-${id}`; // zamanlayıcı kaynaklı işler için oturuma bağlı kimlik
  try {
    await client.query('BEGIN');
    const s = (await client.query('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (s && expected.includes(s.status)) await work(client, s);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    log({ msg: 'zamanlayıcı hatası', sessionId: id, error: err.message });
  } finally {
    client.release();
  }
}

function startMonitor() {
  const loop = () => tick()
    .catch((err) => log({ msg: 'kontrol turu hatası', error: err.message }))
    .finally(() => setTimeout(loop, 5000));
  loop();
}

const handlers = {
  'energy.meter': onMeter,
  'charging.stopped': onStopped,
  'charging.interrupted': onInterrupted,
};

module.exports = { handlers, startMonitor };
