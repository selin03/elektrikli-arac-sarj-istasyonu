// RabbitMQ: energy.meter olaylarını dinler ve saklar.
// Tekrar gelen ölçüm (aynı sessionId + seqNo) birincil anahtar sayesinde yok sayılır: ayrı bir
// processed_messages tablosuna gerek yok, ölçümün kendisi doğal bir tekil anahtar taşıyor [6], [18].
const amqp = require('amqplib');
const { pool } = require('./db');

const EXCHANGE = 'ev.exchange';
const DLX = 'ev.dlx';
const QUEUE = 'telemetry-service';
const SERVICE = 'telemetry-service';

function log(obj) {
  console.log(JSON.stringify({ service: SERVICE, ...obj }));
}

async function onMeter(msg) {
  const r = await pool.query(
    `INSERT INTO meter_readings (session_id, seq_no, meter_wh, power_kw, offline, timestamp)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (session_id, seq_no) DO NOTHING`,
    [msg.sessionId, msg.seqNo, msg.meterWh, msg.powerKw ?? null, !!msg.offline, msg.timestamp || new Date()],
  );
  if (r.rowCount === 0) return log({ correlationId: msg.correlationId, msg: 'tekrar ölçüm atlandı', sessionId: msg.sessionId, seqNo: msg.seqNo });
  if (msg.offline) log({ correlationId: msg.correlationId, msg: 'geç gelen (offline) ölçüm kaydedildi', sessionId: msg.sessionId, seqNo: msg.seqNo });
}

const handlers = { 'energy.meter': onMeter };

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

  const channel = await conn.createChannel();
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(DLX, 'fanout', { durable: true });
  await channel.assertQueue('ev.dlq', { durable: true });
  await channel.bindQueue('ev.dlq', DLX, '');
  await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DLX });
  for (const key of Object.keys(handlers)) await channel.bindQueue(QUEUE, EXCHANGE, key);
  await channel.prefetch(10); // ölçümler birbirinden bağımsız, birkaçı aynı anda işlenebilir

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
  log({ msg: 'RabbitMQ dinleniyor', queue: QUEUE, keys: Object.keys(handlers) });
}

module.exports = { startMessaging };
