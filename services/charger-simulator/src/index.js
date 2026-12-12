// charger-simulator: gerçek şarj cihazlarının yerine geçer (analiz.md 1.6: donanım yok, simülasyon).
// OCPP'deki cihaz davranışını taklit eder [2], [3], [5], [6]:
//   charger.start     -> charging.started (başlangıç sayacı) + her 5 sn energy.meter (kümülatif Wh, artan seqNo)
//   charger.stop      -> charging.stopped
//   charger.interrupt -> charging.interrupted (+ bağlantı kopukken oluşmuş geç ölçüm)
//                        HEARTBEAT_TIMEOUT'ta hiçbir şey göndermez: ölçümler kesilir, session 30 sn sonra fark eder.
// Veritabanı yok; durum bellekte. Simülatör yeniden başlarsa süren oturumlar heartbeat zaman aşımına düşer
// (gerçek bir cihazın elektriği kesilmiş gibi).
const amqp = require('amqplib');
const crypto = require('crypto');
const http = require('http');

const EXCHANGE = 'ev.exchange';
const DLX = 'ev.dlx';
const QUEUE = 'charger-simulator';
const SERVICE = 'charger-simulator';

const METER_INTERVAL_S = 5;                          // ödev: 5 sn'de bir energy.meter
const SPEED = Number(process.env.SIM_SPEED || 30);   // demo hızlandırması: 5 sn'lik tur = 5 x 30 = 150 sn şarj
const IDLE_MINUTES = Number(process.env.SIM_IDLE_MINUTES || 0); // durdurduktan sonra aracın sokette kaldığı süre
const START_FAIL_RATE = Number(process.env.SIM_START_FAIL_RATE || 0); // 0..1: başlatma hatası olasılığı (telafi demosu)

let channel;
const sessions = new Map(); // sessionId -> { connectorId, powerKw, seqNo, meterWh, timer }
const meters = new Map();   // connectorId -> kümülatif sayaç (cihaz ömrü boyunca artar, oturumla sıfırlanmaz) [3]

function log(obj) {
  console.log(JSON.stringify({ service: SERVICE, ...obj }));
}

function publish(routingKey, payload, correlationId) {
  const message = { messageId: crypto.randomUUID(), correlationId, occurredAt: new Date().toISOString(), ...payload };
  channel.publish(EXCHANGE, routingKey, Buffer.from(JSON.stringify(message)), {
    contentType: 'application/json', persistent: true, messageId: message.messageId, correlationId,
  });
}

// O anki şarj gücü: soketin anma gücünün %85-95'i (varsayım: kablo/dönüştürücü kaybı ve dalgalanma)
const currentPower = (ratedKw) => ratedKw * (0.85 + Math.random() * 0.1);

// Bir ölçüm turu: geçen sürede verilen enerjiyi sayaca ekle, energy.meter yayınla
function meterTick(sessionId, correlationId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  const powerKw = currentPower(s.powerKw);
  const wh = Math.round(powerKw * 1000 * (METER_INTERVAL_S * SPEED) / 3600);
  s.meterWh += wh;
  s.seqNo += 1;
  meters.set(s.connectorId, s.meterWh);
  publish('energy.meter', {
    sessionId, connectorId: s.connectorId, seqNo: s.seqNo, meterWh: s.meterWh,
    powerKw: Number(powerKw.toFixed(1)), offline: false, timestamp: new Date().toISOString(),
  }, correlationId);
}

// ---------- Komutlar ----------

function onStart(msg) {
  const { sessionId, connectorId, powerKw, correlationId } = msg;
  if (sessions.has(sessionId)) return; // tekrar gelen komut

  if (Math.random() < START_FAIL_RATE) {
    log({ correlationId, msg: 'başlatma hatası simüle edildi', sessionId });
    return publish('charging.start.failed', { sessionId, connectorId, reason: 'CONNECTOR_LOCK_FAILED' }, correlationId);
  }

  if (!meters.has(connectorId)) meters.set(connectorId, 1_000_000 + Math.floor(Math.random() * 4_000_000));
  const meterStartWh = meters.get(connectorId);
  const s = { connectorId, powerKw: Number(powerKw) || 22, seqNo: 0, meterWh: meterStartWh, correlationId };
  sessions.set(sessionId, s);

  // OCPP: işlem başlarken başlangıç sayacı bildirilir (meterStart) [3]; ilk ölçüm (seqNo 1) de aynı değerle gider,
  // böylece telemetry'deki "son - ilk" hesabı başlangıç sayacıyla aynı sonucu verir.
  publish('charging.started', { sessionId, connectorId, meterStartWh }, correlationId);
  s.seqNo = 1;
  publish('energy.meter', {
    sessionId, connectorId, seqNo: 1, meterWh: meterStartWh, powerKw: 0, offline: false, timestamp: new Date().toISOString(),
  }, correlationId);
  s.timer = setInterval(() => meterTick(sessionId, correlationId), METER_INTERVAL_S * 1000);
  log({ correlationId, msg: 'şarj başladı', sessionId, connectorId, powerKw: s.powerKw, meterStartWh });
}

function onStop(msg) {
  const { sessionId, correlationId } = msg;
  const s = sessions.get(sessionId);
  if (!s) return;
  clearInterval(s.timer);
  sessions.delete(sessionId);
  publish('charging.stopped', { sessionId, connectorId: s.connectorId, meterStopWh: s.meterWh, reason: msg.reason, idleMinutes: IDLE_MINUTES }, correlationId);
  log({ correlationId, msg: 'şarj durdu', sessionId, reason: msg.reason });
}

function onInterrupt(msg) {
  const { sessionId, reason, correlationId } = msg;
  const s = sessions.get(sessionId);
  if (!s) return;
  clearInterval(s.timer);
  sessions.delete(sessionId);

  if (reason === 'HEARTBEAT_TIMEOUT') {
    // Cihazla bağlantı koptu: hiçbir şey gönderilmez. session-service 30 sn ölçüm alamayınca kesintiyi kendisi algılar [5], [7].
    return log({ correlationId, msg: 'bağlantı kesildi (sessiz), heartbeat bekleniyor', sessionId });
  }

  // Kesinti anına kadar verilen, henüz bildirilmemiş enerji (son turdan bu yana geçen yarım tur varsayıldı)
  const cutWh = Math.round(currentPower(s.powerKw) * 1000 * (METER_INTERVAL_S * SPEED / 2) / 3600);
  const cutAt = new Date().toISOString();
  publish('charging.interrupted', { sessionId, connectorId: s.connectorId, reason, meterStopWh: s.meterWh + cutWh }, correlationId);
  log({ correlationId, msg: 'kesinti', sessionId, reason });

  // Bağlantı kopukken oluşan son ölçüm 3 sn GEÇ gelir (OCPP offline bayrağı) [2], [6].
  // session-service 10 sn beklediği için bu ölçüm de faturaya girer.
  setTimeout(() => {
    s.meterWh += cutWh;
    meters.set(s.connectorId, s.meterWh);
    publish('energy.meter', {
      sessionId, connectorId: s.connectorId, seqNo: s.seqNo + 1, meterWh: s.meterWh,
      powerKw: 0, offline: true, timestamp: cutAt,
    }, correlationId);
    log({ correlationId, msg: 'geç ölçüm gönderildi (offline)', sessionId, seqNo: s.seqNo + 1 });
  }, 3000);
}

const handlers = { 'charger.start': onStart, 'charger.stop': onStop, 'charger.interrupt': onInterrupt };

async function main() {
  let conn;
  for (let attempt = 1; ; attempt++) {
    try {
      conn = await amqp.connect(process.env.RABBITMQ_URL);
      break;
    } catch (err) {
      if (attempt >= 15) throw err;
      log({ msg: `RabbitMQ bekleniyor (deneme ${attempt})` });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  conn.on('close', () => { log({ msg: 'RabbitMQ bağlantısı koptu' }); process.exit(1); });

  channel = await conn.createChannel();
  await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await channel.assertExchange(DLX, 'fanout', { durable: true });
  await channel.assertQueue('ev.dlq', { durable: true });
  await channel.bindQueue('ev.dlq', DLX, '');
  await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DLX });
  for (const key of Object.keys(handlers)) await channel.bindQueue(QUEUE, EXCHANGE, key);

  await channel.consume(QUEUE, (m) => {
    let msg;
    try {
      msg = JSON.parse(m.content.toString());
      handlers[m.fields.routingKey](msg);
      channel.ack(m);
    } catch (err) {
      log({ correlationId: msg && msg.correlationId, msg: 'mesaj işlenemedi, DLQ', error: err.message });
      channel.nack(m, false, false);
    }
  });

  // Sağlık kontrolü ve kaç oturumun sürdüğü (sadece iç ağ)
  http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', activeSessions: sessions.size, speed: SPEED }));
  }).listen(3006);

  log({ msg: 'simülatör hazır', speed: SPEED, meterIntervalS: METER_INTERVAL_S, idleMinutes: IDLE_MINUTES, startFailRate: START_FAIL_RATE });
}

main().catch((err) => {
  log({ msg: 'başlatılamadı', error: err.message });
  process.exit(1);
});
