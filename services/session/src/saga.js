// Saga yardımcıları: hem REST uçları hem RabbitMQ işleyicileri kullanır.
const crypto = require('crypto');
const { pool } = require('./db');

const SERVICE = 'session-service';

// Gönderilecek komutu outbox'a yaz (henüz göndermez). client = açık veritabanı işlemi [18].
// Her mesaj ortak alanları taşır: messageId, correlationId, occurredAt (analiz.md 5.1).
async function addToOutbox(client, routingKey, payload, correlationId) {
  const message = {
    messageId: crypto.randomUUID(),
    correlationId,
    occurredAt: new Date().toISOString(),
    ...payload,
  };
  await client.query('INSERT INTO outbox (routing_key, payload) VALUES ($1, $2)', [routingKey, message]);
}

// Saga günlüğüne adım yaz (arayüz geri alınan işlemleri buradan gösterir).
async function addStep(client, sessionId, step, result, message = null) {
  await client.query(
    'INSERT INTO saga_steps (session_id, step, result, message) VALUES ($1, $2, $3, $4)',
    [sessionId, step, result, message],
  );
}

function log(obj) {
  console.log(JSON.stringify({ service: SERVICE, ...obj }));
}

// Mesajı tek işlemde işler. messageId daha önce işlendiyse atlar.
// work(client, session) yalnızca oturum beklenen durumlardan birindeyse çağrılır (satır kilitli: FOR UPDATE).
async function handle(msg, expectedStatuses, work) {
  const client = await pool.connect();
  client.correlationId = msg.correlationId; // setStatus logları da aynı korelasyon ID'sini taşısın
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      'INSERT INTO processed_messages (message_id) VALUES ($1) ON CONFLICT DO NOTHING', [msg.messageId],
    );
    if (ins.rowCount === 0) {
      await client.query('ROLLBACK');
      return log({ correlationId: msg.correlationId, msg: 'tekrar mesaj atlandı', messageId: msg.messageId });
    }
    const s = (await client.query('SELECT * FROM sessions WHERE id = $1 FOR UPDATE', [msg.sessionId])).rows[0];
    if (!s || !expectedStatuses.includes(s.status)) {
      await client.query('COMMIT'); // mesaj işlendi sayılır ama durum değişmez
      return log({ correlationId: msg.correlationId, msg: 'beklenmeyen durumda mesaj atlandı', sessionId: msg.sessionId, status: s && s.status });
    }
    await work(client, s);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function setStatus(client, sessionId, status, extra = {}) {
  const cols = Object.keys(extra);
  const sets = cols.map((c, i) => `${c} = $${i + 3}`);
  await client.query(
    `UPDATE sessions SET ${['status = $2', ...sets].join(', ')} WHERE id = $1`,
    [sessionId, status, ...cols.map((c) => extra[c])],
  );
  log({ correlationId: client.correlationId, msg: 'durum', sessionId, status });
}

// Arayüzde gösterilecek Türkçe nedenler
const REASON_TEXT = {
  CONNECTOR_NOT_FOUND: 'Soket bulunamadı',
  CONNECTOR_RESERVED: 'Soket başka bir oturuma ayrılmış',
  CONNECTOR_CHARGING: 'Sokette başka bir şarj sürüyor',
  CONNECTOR_FAULTED: 'Soket arızalı',
  INSUFFICIENT_BALANCE: 'Yetersiz bakiye',
  INVALID_AMOUNT: 'Geçersiz provizyon tutarı',
  START_TIMEOUT: 'Şarj cihazı yanıt vermedi',
};
const reasonText = (r) => REASON_TEXT[r] || r;

// Şarj başlamadı (cihaz hata verdi ya da yanıt vermedi): önceki iki adımı ters sırayla geri al [19].
async function compensateStart(client, s, reason, correlationId) {
  await addStep(client, s.id, 'START_CHARGING', 'FAILED', reasonText(reason));
  await addToOutbox(client, 'billing.hold.cancel', { sessionId: s.id }, correlationId);
  await addStep(client, s.id, 'CANCEL_HOLD', 'COMPENSATED', 'Provizyon iptal edildi, para cüzdana döndü');
  await addToOutbox(client, 'station.release', { sessionId: s.id, connectorId: s.connector_id, faulted: false }, correlationId);
  await addStep(client, s.id, 'RELEASE_CONNECTOR', 'COMPENSATED', 'Soket serbest bırakıldı');
  await setStatus(client, s.id, 'CANCELLED', { failure_reason: reasonText(reason), ended_at: new Date() });
}

module.exports = { addToOutbox, addStep, handle, setStatus, compensateStart, reasonText, log };

