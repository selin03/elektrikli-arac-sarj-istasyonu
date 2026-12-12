// RabbitMQ: Saga komutlarını dinler ve sonucu geri yayınlar.
//
// Tek bir topic exchange kullanılır: ev.exchange (analiz.md 5.1).
//   station.reserve   (session -> station)  : soketi oturuma ayır      -> station.reserved | station.reserve.failed
//   station.release   (session -> station)  : soketi serbest bırak (telafi veya oturum sonu)
//   charging.started  (simulator -> herkes) : şarj başladı, soket CHARGING olur
//
// Güvenilirlik [18], [22]:
//   - Mesaj ancak işlendikten sonra onaylanır (ack); servis çökerse mesaj kuyrukta kalır.
//   - Her mesajın messageId'si processed_messages tablosuna yazılır; aynı mesaj tekrar gelirse atlanır.
//   - İşlenemeyen mesaj dead-letter kuyruğuna (ev.dlq) düşer.
const amqp = require('amqplib');
const crypto = require('crypto');
const { pool } = require('./db');

const EXCHANGE = 'ev.exchange';
const DLX = 'ev.dlx';
const QUEUE = 'station-service';
const SERVICE = 'station-service';

let channel;

function log(obj) {
  console.log(JSON.stringify({ service: SERVICE, ...obj }));
}

// Olay yayınla. Her mesaj ortak alanları taşır: messageId, correlationId, occurredAt.
function publish(routingKey, payload, correlationId) {
  const message = {
    messageId: crypto.randomUUID(),
    correlationId,
    occurredAt: new Date().toISOString(),
    ...payload,
  };
  channel.publish(EXCHANGE, routingKey, Buffer.from(JSON.stringify(message)), {
    contentType: 'application/json',
    persistent: true, // RabbitMQ yeniden başlasa da mesaj kaybolmasın
    messageId: message.messageId,
    correlationId,
  });
  log({ correlationId, msg: 'yayınlandı', routingKey, sessionId: payload.sessionId });
}

// Bir mesajı tek bir veritabanı işlemi (transaction) içinde işler.
// messageId daha önce yazıldıysa hiçbir şey yapmaz (idempotent tüketici).
async function handleOnce(messageId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      'INSERT INTO processed_messages (message_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [messageId]
    );
    if (ins.rowCount === 0) {
      await client.query('ROLLBACK');
      return { duplicate: true };
    }
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------- Komut işleyicileri ----------

// Saga adım 1: soketi ayır. Sadece AVAILABLE soket RESERVED yapılabilir (semantik kilit [19]).
async function onReserve(msg) {
  const { sessionId, connectorId, correlationId } = msg;
  const result = await handleOnce(msg.messageId, async (client) => {
    // FOR UPDATE: aynı soketi aynı anda iki oturum ayıramaz
    const r = await client.query('SELECT * FROM connectors WHERE id = $1 FOR UPDATE', [connectorId]);
    const c = r.rows[0];
    if (!c) return { ok: false, reason: 'CONNECTOR_NOT_FOUND' };
    if (c.status !== 'AVAILABLE') return { ok: false, reason: `CONNECTOR_${c.status}` };
    await client.query(
      `UPDATE connectors SET status = 'RESERVED', current_session_id = $2 WHERE id = $1`,
      [connectorId, sessionId]
    );
    return { ok: true };
  });
  if (result.duplicate) return log({ correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });

  if (result.ok) publish('station.reserved', { sessionId, connectorId }, correlationId);
  else publish('station.reserve.failed', { sessionId, connectorId, reason: result.reason }, correlationId);
}

// Telafi veya oturum sonu: soketi serbest bırak.
// faulted=true ise (ör. CONNECTOR_FAULT kesintisi) soket FAULTED olur, operatör onarınca açar [7].
// Sadece bu oturumun kilitlediği soket bırakılır; başka oturumun soketine dokunulmaz.
async function onRelease(msg) {
  const { sessionId, connectorId, faulted, correlationId } = msg;
  const result = await handleOnce(msg.messageId, async (client) => {
    const r = await client.query(
      `UPDATE connectors SET status = $3, current_session_id = NULL
       WHERE id = $1 AND current_session_id = $2`,
      [connectorId, sessionId, faulted ? 'FAULTED' : 'AVAILABLE']
    );
    return { updated: r.rowCount };
  });
  if (result.duplicate) return log({ correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });
  log({ correlationId, msg: 'soket serbest bırakıldı', sessionId, connectorId, faulted: !!faulted, updated: result.updated });
}

// Şarj fiilen başladı: RESERVED -> CHARGING
async function onChargingStarted(msg) {
  const { sessionId, connectorId, correlationId } = msg;
  const result = await handleOnce(msg.messageId, (client) =>
    client.query(
      `UPDATE connectors SET status = 'CHARGING' WHERE id = $1 AND current_session_id = $2`,
      [connectorId, sessionId]
    )
  );
  if (result.duplicate) return;
  log({ correlationId, msg: 'soket CHARGING', sessionId, connectorId });
}

const handlers = {
  'station.reserve': onReserve,
  'station.release': onRelease,
  'charging.started': onChargingStarted,
};

// RabbitMQ'ya bağlan; RabbitMQ henüz hazır değilse birkaç kez tekrar dene.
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
    process.exit(1); // docker compose "restart: on-failure" ile tekrar açar
  });

  channel = await conn.createChannel();
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });

  // Dead-letter: işlenemeyen mesajlar buraya düşer [22]
  await channel.assertExchange(DLX, 'fanout', { durable: true });
  await channel.assertQueue('ev.dlq', { durable: true });
  await channel.bindQueue('ev.dlq', DLX, '');

  await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DLX });
  for (const key of Object.keys(handlers)) await channel.bindQueue(QUEUE, EXCHANGE, key);
  await channel.prefetch(1); // mesajları sırayla, birer birer işle

  await channel.consume(QUEUE, async (m) => {
    let msg;
    try {
      msg = JSON.parse(m.content.toString());
      await handlers[m.fields.routingKey](msg);
      channel.ack(m);
    } catch (err) {
      log({ correlationId: msg && msg.correlationId, msg: 'mesaj işlenemedi, DLQ', routingKey: m.fields.routingKey, error: err.message });
      channel.nack(m, false, false); // tekrar kuyruğa koyma -> DLQ
    }
  });
  log({ msg: 'RabbitMQ dinleniyor', queue: QUEUE, keys: Object.keys(handlers) });
}

module.exports = { startMessaging };
