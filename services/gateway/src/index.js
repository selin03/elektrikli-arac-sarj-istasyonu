// API Gateway: arayüzden gelen her istek önce buraya gelir.
// Sırayla: korelasyon ID ekle -> logla -> kuralı bul -> token ve rolü kontrol et -> servise ilet.
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { findRule } = require('./rules');

const app = express();
const JWT_SECRET = process.env.JWT_SECRET;

function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

// Arayüz (React) farklı bir portta çalışacağı için tarayıcının isteğe izin vermesi gerekir (CORS).
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Correlation-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'X-Correlation-Id, Location');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// 1) Korelasyon ID: isteğin takip numarası. Gelen istekte yoksa üretilir,
//    servislere iletilir ve cevapta geri döner. Aynı numara tüm servis loglarında görünür.
app.use((req, res, next) => {
  req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID();
  res.setHeader('X-Correlation-Id', req.correlationId);
  next();
});

// 2) Her isteği JSON log satırı olarak yaz
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      service: 'api-gateway',
      correlationId: req.correlationId,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      userId: req.user ? req.user.id : null,
      durationMs: Date.now() - start,
    }));
  });
  next();
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));

// 3) Kural, kimlik (401) ve yetki (403) kontrolü
app.use((req, res, next) => {
  const path = req.path;
  const { rule, pathExists } = findRule(req.method, path);
  if (!rule) {
    return pathExists
      ? sendError(req, res, 405, 'METHOD_NOT_ALLOWED', `${req.method} bu adreste desteklenmiyor`)
      : sendError(req, res, 404, 'NOT_FOUND', 'Böyle bir uç nokta yok');
  }
  req.rule = rule;

  if (rule.roles === null) return next(); // herkese açık (kayıt, giriş)

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return sendError(req, res, 401, 'UNAUTHORIZED', 'Bu işlem için giriş yapmalısın (token yok)');

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = { id: payload.sub, role: payload.role };
  } catch {
    return sendError(req, res, 401, 'UNAUTHORIZED', 'Token geçersiz veya süresi dolmuş');
  }

  if (rule.roles !== 'ANY' && !rule.roles.includes(req.user.role)) {
    return sendError(req, res, 403, 'FORBIDDEN', `Bu işlem için ${rule.roles.join(' veya ')} rolü gerekli`);
  }
  next();
});

// 4) İsteği ilgili servise ilet. Servisler kullanıcıyı token'ı tekrar çözmeden
//    X-User-Id ve X-User-Role başlıklarından tanır.
const proxy = createProxyMiddleware({
  router: (req) => req.rule.target,
  changeOrigin: true,
  proxyTimeout: 10000,
  on: {
    proxyReq: (proxyReq, req) => {
      proxyReq.removeHeader('x-user-id'); // dışarıdan sahte başlık gönderilemesin
      proxyReq.removeHeader('x-user-role');
      proxyReq.setHeader('X-Correlation-Id', req.correlationId);
      if (req.user) {
        proxyReq.setHeader('X-User-Id', req.user.id);
        proxyReq.setHeader('X-User-Role', req.user.role);
      }
    },
    error: (err, req, res) => {
      // Servis kapalı veya cevap vermiyorsa
      if (!res.headersSent) {
        sendError(req, res, 503, 'SERVICE_UNAVAILABLE', 'İlgili servis şu anda yanıt vermiyor');
      }
    },
  },
});
app.use(proxy);

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(JSON.stringify({ service: 'api-gateway', msg: `listening on ${PORT}` })));
