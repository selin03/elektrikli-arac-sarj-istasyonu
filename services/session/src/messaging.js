// RabbitMQ: Saga orkestratörü. Katılımcıların cevaplarını dinler, sıradaki komutu veya telafiyi gönderir.
//
// Saga (orkestrasyon) [16], [17], [19] — analiz.md 5.2:
//   station.reserve ─► station.reserved ─► billing.hold ─► billing.hold.placed ─► charger.start ─► charging.started
//          │                                   │                                       │
//          ▼ station.reserve.failed            ▼ billing.hold.failed                   ▼ charging.start.failed
//      CANCELLED                       telafi: station.release              telafi: billing.hold.cancel + station.release
//                                          CANCELLED                                CANCELLED
//
// Güvenilirlik [18], [22]: idempotent tüketici (processed_messages), outbox, DLQ.
// Beklenmeyen sırada gelen mesaj (ör. iptal edilmiş oturuma geç gelen cevap) durumu bozmaz: atlanır.
const amqp = require('amqplib');
const { pool } = require('./db');
const { addToOutbox, addStep, handle, setStatus, compensateStart, reasonText, log } = require('./saga');
const lifecycle = require('./lifecycle');

const EXCHANGE = 'ev.exchange';
const DLX = 'ev.dlx';
const QUEUE = 'session-service';

let channel;

// ---------- Saga adım 1: soket ayırma cevabı ----------

async function onReserved(msg) {
  await handle(msg, ['CREATED'], async (client, s) => {
    await addStep(client, s.id, 'RESERVE_CONNECTOR', 'SUCCEEDED');
    await setStatus(client, s.id, 'CONNECTOR_RESERVED');
    // Sıradaki adım: ön provizyon
    await addToOutbox(client, 'billing.hold',
      { sessionId: s.id, userId: s.user_id, amount: Number(s.hold_amount) }, msg.correlationId);
  });
}

async function onReserveFailed(msg) {
  await handle(msg, ['CREATED'], async (client, s) => {
    // İlk adım başarısız: geri alınacak bir şey yok
    await addStep(client, s.id, 'RESERVE_CONNECTOR', 'FAILED', reasonText(msg.reason));
    await setStatus(client, s.id, 'CANCELLED', { failure_reason: reasonText(msg.reason), ended_at: new Date() });
  });
}

// ---------- Saga adım 2: ön provizyon cevabı ----------

async function onHoldPlaced(msg) {
  await handle(msg, ['CONNECTOR_RESERVED'], async (client, s) => {
    await addStep(client, s.id, 'PLACE_HOLD', 'SUCCEEDED', `${msg.amount} TL bloke edildi`);
    await setStatus(client, s.id, 'AUTHORIZED');
    // Sıradaki adım (pivot): şarjı başlat. Sayaç sıfırlanmasın diye kWh hesaplanırken ilk ölçüm esas alınır [3].
    await addToOutbox(client, 'charger.start',
      { sessionId: s.id, connectorId: s.connector_id, powerKw: Number(s.power_kw) }, msg.correlationId);
  });
}

async function onHoldFailed(msg) {
  await handle(msg, ['CONNECTOR_RESERVED'], async (client, s) => {
    await addStep(client, s.id, 'PLACE_HOLD', 'FAILED', reasonText(msg.reason));
    // Telafi: 1. adımı geri al -> soketi serbest bırak
    await addToOutbox(client, 'station.release', { sessionId: s.id, connectorId: s.connector_id, faulted: false }, msg.correlationId);
    await addStep(client, s.id, 'RELEASE_CONNECTOR', 'COMPENSATED', 'Soket serbest bırakıldı');
    await setStatus(client, s.id, 'CANCELLED', { failure_reason: reasonText(msg.reason), ended_at: new Date() });
  });
}

// ---------- Saga adım 3 (pivot): şarj başladı mı? ----------

async function onChargingStarted(msg) {
  await handle(msg, ['AUTHORIZED'], async (client, s) => {
    await addStep(client, s.id, 'START_CHARGING', 'SUCCEEDED');
    // Başlangıç sayacı (OCPP meterStart [3]) varsa kaydedilir; yoksa ilk energy.meter ölçümü esas alınır
    const extra = { started_at: new Date(), last_meter_at: new Date() };
    if (Number.isInteger(msg.meterStartWh)) extra.start_meter_wh = msg.meterStartWh;
    await setStatus(client, s.id, 'CHARGING', extra);
  });
}

async function onChargingStartFailed(msg) {
  await handle(msg, ['AUTHORIZED'], (client, s) => compensateStart(client, s, msg.reason || 'START_FAILED', msg.correlationId));
}

// ---------- Faturalama cevabı ----------

async function onCaptured(msg) {
  await handle(msg, ['BILLING'], async (client, s) => {
    await setStatus(client, s.id, 'BILLED', { invoice: msg });
  });
}

async function onPaymentFailed(msg) {
  await handle(msg, ['BILLING'], async (client, s) => {
    await setStatus(client, s.id, 'PAYMENT_FAILED', { invoice: msg });
  });
}

const handlers = {
  'station.reserved': onReserved,
  'station.reserve.failed': onReserveFailed,
  'billing.hold.placed': onHoldPlaced,
  'billing.hold.failed': onHoldFailed,
  'charging.started': onChargingStarted,
  'charging.start.failed': onChargingStartFailed,
  'billing.captured': onCaptured,
  'billing.payment.failed': onPaymentFailed,
  ...lifecycle.handlers, // energy.meter, charging.stopped, charging.interrupted
};

// ---------- Outbox gönderici [18] (billing-service ile aynı) ----------
async function relayOutbox() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM outbox WHERE sent_at IS NULL ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED',
    );
    for (const row of rows) {
      const m = row.payload;
      channel.publish(EXCHANGE, row.routing_key, Buffer.from(JSON.stringify(m)), {
        contentType: 'application/json', persistent: true, messageId: m.messageId, correlationId: m.correlationId,
      });
    }
    if (rows.length) {
      await channel.waitForConfirms();
      await client.query('UPDATE outbox SET sent_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
      for (const row of rows) {
        log({ correlationId: row.payload.correlationId, msg: 'yayınlandı', routingKey: row.routing_key, sessionId: row.payload.sessionId });
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    log({ msg: 'outbox gönderilemedi, tekrar denenecek', error: err.message });
  } finally {
    client.release();
  }
}

async function startMessaging() {
  const url = process.env.RABBITMQ_URL;
  let conn;
  for (let attempt = 1; ; attempt++) {
    try {
      conn = await amqp.connect(url);
      break;
    } catch (err) {
      if (attempt >= 15) throw err;
      log({ msg: `RabbitMQ bekleniyor (deneme ${attempt})` });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  conn.on('close', () => {
    log({ msg: 'RabbitMQ bağlantısı koptu, servis yeniden başlatılacak' });
    process.exit(1);
  });

  channel = await conn.createConfirmChannel();
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(DLX, 'fanout', { durable: true });
  await channel.assertQueue('ev.dlq', { durable: true });
  await channel.bindQueue('ev.dlq', DLX, '');

  await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DLX });
  for (const key of Object.keys(handlers)) await channel.bindQueue(QUEUE, EXCHANGE, key);
  await channel.prefetch(1);

  await channel.consume(QUEUE, async (m) => {
    let msg;
    try {
      msg = JSON.parse(m.content.toString());
      await handlers[m.fields.routingKey](msg);
      channel.ack(m);
    } catch (err) {
      log({ correlationId: msg && msg.correlationId, msg: 'mesaj işlenemedi, DLQ', routingKey: m.fields.routingKey, error: err.message });
      channel.nack(m, false, false);
    }
  });

  const loop = () => relayOutbox().finally(() => setTimeout(loop, 1000));
  loop();
  lifecycle.startMonitor(); // zaman aşımı ve faturalama döngüsü

  log({ msg: 'RabbitMQ dinleniyor', queue: QUEUE, keys: Object.keys(handlers) });
}

module.exports = { startMessaging };
