// auth-service giriş noktası: Express uygulamasını kurar ve başlatır.
const express = require('express');
const crypto = require('crypto');
const { initDb } = require('./db');
const { router, sendError } = require('./routes');

const app = express();
app.use(express.json());

// Korelasyon ID: gateway her isteğe X-Correlation-Id ekler.
// Doğrudan gelen isteklerde yoksa burada üretiriz; cevapta da geri döneriz.
app.use((req, res, next) => {
  req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  res.setHeader('X-Correlation-Id', req.correlationId);
  next();
});

// Her isteği tek satır JSON olarak logla (merkezi loglama için).
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      service: 'auth-service',
      correlationId: req.correlationId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
    }));
  });
  next();
});

// Docker'ın "servis ayakta mı" kontrolü için
app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/v1/auth', router);

// Tanımsız adres
app.use((req, res) => sendError(req, res, 404, 'NOT_FOUND', 'Böyle bir uç nokta yok'));

// Beklenmeyen hata: ayrıntıyı loga yaz, kullanıcıya genel mesaj dön
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'Gövde geçerli JSON değil');
  }
  console.error(JSON.stringify({ service: 'auth-service', correlationId: req.correlationId, error: err.message }));
  sendError(req, res, 500, 'INTERNAL_ERROR', 'Beklenmeyen bir hata oluştu');
});

const PORT = process.env.PORT || 3001;

initDb()
  .then(() => app.listen(PORT, () => console.log(JSON.stringify({ service: 'auth-service', msg: `listening on ${PORT}` }))))
  .catch((err) => {
    console.error('Veritabanına bağlanılamadı:', err.message);
    process.exit(1);
  });
