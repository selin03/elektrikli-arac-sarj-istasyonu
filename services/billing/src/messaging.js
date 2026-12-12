// RabbitMQ: Saga komutlarını dinler; sonuçları OUTBOX üzerinden yayınlar.
//
// Tek bir topic exchange kullanılır: ev.exchange (analiz.md 5.1).
//   billing.hold         (session -> billing) : ön provizyon al      -> billing.hold.placed | billing.hold.failed
//   billing.hold.cancel  (session -> billing) : provizyonu iptal et (Saga telafisi)
//   billing.capture      (session -> billing) : faturala, tahsil et, kalanı iade et -> billing.captured | billing.payment.failed
//
// Güvenilirlik [18], [22]:
//   - Mesaj ancak işlendikten sonra onaylanır (ack); servis çökerse mesaj kuyrukta kalır.
//   - Her mesajın messageId'si processed_messages tablosuna yazılır; aynı mesaj tekrar gelirse atlanır.
//   - Cevap mesajı doğrudan yayınlanmaz: para hareketiyle AYNI işlemde outbox tablosuna yazılır,
//     ayrı bir döngü (relayOutbox) RabbitMQ'ya gönderir. "Para bloke edildi ama mesaj gitmedi" olamaz.
//   - İşlenemeyen mesaj dead-letter kuyruğuna (ev.dlq) düşer.
const amqp = require('amqplib');
const crypto = require('crypto');
const { pool } = require('./db');

const EXCHANGE = 'ev.exchange';
const DLX = 'ev.dlx';
const QUEUE = 'billing-service';
const SERVICE = 'billing-service';

let channel;

function log(obj) {
  console.log(JSON.stringify({ service: SERVICE, ...obj }));
}

// Cevap mesajını outbox'a yaz (henüz göndermez). client = açık işlem.
// Her mesaj ortak alanları taşır: messageId, correlationId, occurredAt.
async function addToOutbox(client, routingKey, payload, correlationId) {
  const message = {
    messageId: crypto.randomUUID(),
    correlationId,
    occurredAt: new Date().toISOString(),
    ...payload,
  };
  await client.query('INSERT INTO outbox (routing_key, payload) VALUES ($1, $2)', [routingKey, message]);
}

// Bir mesajı tek bir veritabanı işlemi (transaction) içinde işler.
// messageId daha önce yazıldıysa hiçbir şey yapmaz (idempotent tüketici).
async function handleOnce(messageId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      'INSERT INTO processed_messages (message_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [messageId],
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

// Saga adım 2: ön provizyon al [14], [15].
// Tutarı session-service hesaplar: tahmini enerji (68 kWh) x soketin kWh fiyatı [15], [29], [30], [31].
// Bakiye yetmezse billing.hold.failed -> session telafiye geçer (soketi serbest bırakır).
async function onHold(msg) {
  const { sessionId, userId, amount, correlationId } = msg;
  const result = await handleOnce(msg.messageId, async (client) => {
    await client.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
    // FOR UPDATE: aynı cüzdandan aynı anda iki provizyon alınamaz
    const w = (await client.query('SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];

    if (!(Number(amount) > 0)) {
      await addToOutbox(client, 'billing.hold.failed', { sessionId, reason: 'INVALID_AMOUNT' }, correlationId);
      return { ok: false, reason: 'INVALID_AMOUNT' };
    }
    if (Number(w.balance) < Number(amount)) {
      await addToOutbox(client, 'billing.hold.failed',
        { sessionId, reason: 'INSUFFICIENT_BALANCE', balance: Number(w.balance), required: Number(amount) }, correlationId);
      return { ok: false, reason: 'INSUFFICIENT_BALANCE' };
    }

    // Bakiyeden düş, bloke tutarına ekle; provizyonu ve hareketi kaydet
    await client.query(
      'UPDATE wallets SET balance = balance - $2, held_amount = held_amount + $2, updated_at = now() WHERE user_id = $1',
      [userId, amount],
    );
    const h = await client.query(
      "INSERT INTO holds (session_id, user_id, amount, status) VALUES ($1, $2, $3, 'HELD') RETURNING id",
      [sessionId, userId, amount],
    );
    await client.query(
      "INSERT INTO wallet_transactions (user_id, type, amount, session_id) VALUES ($1, 'HOLD_PLACED', $2, $3)",
      [userId, amount, sessionId],
    );
    await addToOutbox(client, 'billing.hold.placed', { sessionId, holdId: h.rows[0].id, amount: Number(amount) }, correlationId);
    return { ok: true };
  });
  if (result.duplicate) return log({ correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });
  log({ correlationId, msg: result.ok ? 'provizyon alındı' : 'provizyon reddedildi', sessionId, amount, reason: result.reason });
}

// Saga telafisi: provizyonu iptal et, bloke edilen para bakiyeye geri döner.
// Sadece HELD durumundaki provizyon iptal edilir (tahsil edilmiş olana dokunulmaz).
async function onHoldCancel(msg) {
  const { sessionId, correlationId } = msg;
  const result = await handleOnce(msg.messageId, async (client) => {
    const h = (await client.query(
      "UPDATE holds SET status = 'CANCELLED', closed_at = now() WHERE session_id = $1 AND status = 'HELD' RETURNING *",
      [sessionId],
    )).rows[0];
    if (!h) return { cancelled: false };
    await client.query(
      'UPDATE wallets SET balance = balance + $2, held_amount = held_amount - $2, updated_at = now() WHERE user_id = $1',
      [h.user_id, h.amount],
    );
    await client.query(
      "INSERT INTO wallet_transactions (user_id, type, amount, session_id) VALUES ($1, 'HOLD_CANCELLED', $2, $3)",
      [h.user_id, h.amount, sessionId],
    );
    return { cancelled: true, amount: Number(h.amount) };
  });
  if (result.duplicate) return log({ correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });
  log({ correlationId, msg: 'provizyon iptal (telafi)', sessionId, ...result });
}

// ---------- Tahsilat (oturum bitince) ----------

const CALC_URL = process.env.CALCULATE_INVOICE_URL || 'http://calculate-invoice:8080/calculate';
const round2 = (x) => Math.round(x * 100) / 100;

// calculate-invoice fonksiyonunu HTTP ile çağır (senkron; analiz.md 4).
// Geçici bir hata olursa 3 kez, artan bekleme ile dener; yine olmazsa hata fırlatır -> mesaj DLQ'ya düşer.
async function callCalculateInvoice(body, correlationId) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(CALC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Correlation-Id': correlationId || '' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      const json = await r.json();
      if (!r.ok) throw new Error(`calculate-invoice ${r.status}: ${json.error && json.error.message}`);
      return json;
    } catch (err) {
      if (attempt >= 3) throw err;
      log({ correlationId, msg: `calculate-invoice tekrar deneniyor (${attempt})`, error: err.message });
      await new Promise((res) => setTimeout(res, 1000 * attempt));
    }
  }
}

// Fatura tutarını provizyondan tahsil et, kalanı iade et [14], [15].
// Tutar provizyonu aşarsa (ör. işgaliye) fark bakiyeden alınır; o da yetmezse PAYMENT_FAILED + borç [15].
async function onCapture(msg) {
  const { sessionId, userId, energyWh, idleMinutes = 0, stopReason, tariffSnapshot, correlationId } = msg;

  // 1) Tutarı hesaplat. HTTP çağrısı veritabanı işleminin DIŞINDA yapılır (işlem uzun süre açık kalmasın).
  const calc = await callCalculateInvoice({ energyWh, idleMinutes, stopReason, tariff: tariffSnapshot }, correlationId);
  const total = calc.total;

  // 2) Para hareketleri + fatura + cevap mesajı tek işlemde
  const result = await handleOnce(msg.messageId, async (client) => {
    await client.query('INSERT INTO wallets (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId]);
    await client.query('SELECT 1 FROM wallets WHERE user_id = $1 FOR UPDATE', [userId]);
    const hold = (await client.query(
      "SELECT * FROM holds WHERE session_id = $1 AND status = 'HELD' FOR UPDATE", [sessionId],
    )).rows[0];
    const holdAmount = hold ? Number(hold.amount) : 0;

    const fromHold = Math.min(total, holdAmount);          // provizyondan tahsil edilen
    const refund = round2(holdAmount - fromHold);          // provizyondan iade edilen
    const rest = round2(total - fromHold);                 // provizyonu aşan kısım
    const w = (await client.query('SELECT balance FROM wallets WHERE user_id = $1', [userId])).rows[0];
    const fromBalance = Math.min(rest, Number(w.balance)); // aşan kısım bakiyeden
    const debt = round2(rest - fromBalance);               // hiç tahsil edilemeyen kısım -> borç

    // Cüzdan: bloke kalkar, iade bakiyeye döner, aşan kısım bakiyeden düşer, ödenemeyen borca yazılır
    await client.query(
      `UPDATE wallets SET held_amount = held_amount - $2, balance = balance + $3 - $4, debt = debt + $5, updated_at = now()
       WHERE user_id = $1`,
      [userId, holdAmount, refund, fromBalance, debt],
    );
    if (hold) await client.query("UPDATE holds SET status = 'CAPTURED', closed_at = now() WHERE id = $1", [hold.id]);

    const tx = (type, amount) => client.query(
      'INSERT INTO wallet_transactions (user_id, type, amount, session_id) VALUES ($1, $2, $3, $4)',
      [userId, type, amount, sessionId],
    );
    if (fromHold + fromBalance > 0) await tx('CAPTURED', round2(fromHold + fromBalance));
    if (refund > 0) await tx('RELEASED', refund);

    // Fatura: kesinleşir, sonradan değiştirilmez [11]
    const status = debt > 0 ? 'PAYMENT_FAILED' : calc.status === 'FREE' ? 'FREE' : 'PAID';
    const seq = (await client.query("SELECT nextval('invoice_no_seq') AS n")).rows[0].n;
    const invoiceNo = `INV-${new Date().getFullYear()}-${String(seq).padStart(6, '0')}`;
    const inv = (await client.query(
      `INSERT INTO invoices (invoice_no, session_id, user_id, status, stop_reason, energy_kwh, lines, total,
                             hold_amount, refunded_amount, currency, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [invoiceNo, sessionId, userId, status, stopReason, calc.energyKwh, JSON.stringify(calc.lines), total,
        holdAmount, refund, calc.currency || 'TRY', calc.note || null],
    )).rows[0];

    // session-service v2 uç noktası maliyet kırılımını bu özetten gösterir
    const summary = {
      sessionId, invoiceId: inv.id, invoiceNo, status, total, refundedAmount: refund,
      holdAmount, energyKwh: calc.energyKwh, lines: calc.lines, note: calc.note || null,
    };
    if (debt > 0) await addToOutbox(client, 'billing.payment.failed', { ...summary, debt }, correlationId);
    else await addToOutbox(client, 'billing.captured', summary, correlationId);
    return summary;
  });
  if (result.duplicate) return log({ correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });
  log({ correlationId, msg: 'faturalandı', ...result });
}

const handlers = {
  'billing.hold': onHold,
  'billing.hold.cancel': onHoldCancel,
  'billing.capture': onCapture,
};

// ---------- Outbox gönderici [18] ----------
// Her saniye gönderilmemiş mesajları alır, RabbitMQ'ya yollar, RabbitMQ "aldım" deyince (confirm) sent_at'i doldurur.
// Servis gönderim arasında çökerse mesaj tekrar gönderilebilir; alıcılar messageId ile tekrarı atladığı için sorun olmaz.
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
        contentType: 'application/json',
        persistent: true,
        messageId: m.messageId,
        correlationId: m.correlationId,
      });
    }
    if (rows.length) {
      await channel.waitForConfirms(); // RabbitMQ hepsini aldığını onaylayana kadar bekle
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

  // Confirm channel: yayınlanan her mesaj için RabbitMQ'dan "aldım" onayı gelir (outbox için gerekli)
  channel = await conn.createConfirmChannel();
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

  // Outbox döngüsü: bir tur bitmeden yenisi başlamasın diye setTimeout zinciri
  const loop = () => relayOutbox().finally(() => setTimeout(loop, 1000));
  loop();

  log({ msg: 'RabbitMQ dinleniyor', queue: QUEUE, keys: Object.keys(handlers) });
}

module.exports = { startMessaging, handlers, handleOnce, addToOutbox, log };
