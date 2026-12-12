// session-service giriş noktası (Saga orkestratörü): Express uygulamasını ve RabbitMQ dinleyicisini başlatır.
const express = require('express');
const crypto = require('crypto');
const { initDb } = require('./db');
const { router, routerV2, sendError } = require('./routes');
const { startMessaging } = require('./messaging');

const SERVICE = 'session-service';
const app = express();
app.use(express.json());

// Korelasyon ID: gateway her isteğe X-Correlation-Id ekler; yoksa burada üretilir.
app.use((req, res, next) => {
  req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  res.setHeader('X-Correlation-Id', req.correlationId);
  next();
});

// Her isteği tek satır JSON olarak logla (merkezi loglama için)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      service: SERVICE,
      correlationId: req.correlationId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
    }));
  });
  next();
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/v1', router);
app.use('/api/v2', routerV2); // v2: maliyet kırılımı + ölçüm zaman çizelgesi

app.use((req, res) => sendError(req, res, 404, 'NOT_FOUND', 'Böyle bir uç nokta yok'));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return sendError(req, res, 400, 'VALIDATION_ERROR', 'Gövde geçerli JSON değil');
  }
  console.error(JSON.stringify({ service: SERVICE, correlationId: req.correlationId, error: err.message }));
  sendError(req, res, 500, 'INTERNAL_ERROR', 'Beklenmeyen bir hata oluştu');
});

const PORT = process.env.PORT || 3003;

initDb()
  .then(startMessaging)
  .then(() => app.listen(PORT, () => console.log(JSON.stringify({ service: SERVICE, msg: `listening on ${PORT}` }))))
  .catch((err) => {
    console.error(JSON.stringify({ service: SERVICE, msg: 'başlatılamadı', error: err.message }));
    process.exit(1);
  });
