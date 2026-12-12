// openapi.yaml'daki üç uç noktanın kodu: register, login, me.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool } = require('./db');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET;
const TOKEN_TTL_SECONDS = 3600; // token 1 saat geçerli

// Tüm servislerde aynı hata biçimi: { error: { code, message, correlationId } }
function sendError(req, res, status, code, message) {
  res.status(status).json({ error: { code, message, correlationId: req.correlationId } });
}

// Veritabanı satırını API'deki User biçimine çevirir (şifre özeti asla dışarı çıkmaz).
function toUser(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
    createdAt: row.created_at,
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /api/v1/auth/register -> 201 | 400 | 409
router.post('/register', async (req, res, next) => {
  try {
    const { email, password, fullName } = req.body || {};
    if (!email || !EMAIL_RE.test(email)) return sendError(req, res, 400, 'VALIDATION_ERROR', 'Geçerli bir email gerekli');
    if (!password || password.length < 6) return sendError(req, res, 400, 'VALIDATION_ERROR', 'Şifre en az 6 karakter olmalı');
    if (!fullName) return sendError(req, res, 400, 'VALIDATION_ERROR', 'fullName alanı zorunlu');

    const hash = await bcrypt.hash(password, 10); // şifre düz metin saklanmaz
    const result = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, $3, 'DRIVER')
       RETURNING *`,
      [email.toLowerCase(), hash, fullName]
    );
    res.status(201).json(toUser(result.rows[0]));
  } catch (err) {
    if (err.code === '23505') {
      // 23505 = PostgreSQL "unique" ihlali: bu email zaten kayıtlı
      return sendError(req, res, 409, 'EMAIL_TAKEN', 'Bu email ile kayıtlı bir hesap var');
    }
    next(err);
  }
});

// POST /api/v1/auth/login -> 200 | 400 | 401
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return sendError(req, res, 400, 'VALIDATION_ERROR', 'email ve password zorunlu');

    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    const row = result.rows[0];
    // Email mi yanlış şifre mi, ayırt etmeden aynı cevabı veriyoruz (güvenlik).
    if (!row || !(await bcrypt.compare(password, row.password_hash))) {
      return sendError(req, res, 401, 'INVALID_CREDENTIALS', 'Email veya şifre hatalı');
    }

    // Token içine kullanıcının kimliğini (sub) ve rolünü koyuyoruz; gateway bunları okuyacak.
    const token = jwt.sign({ sub: row.id, role: row.role, email: row.email }, JWT_SECRET, {
      expiresIn: TOKEN_TTL_SECONDS,
    });
    res.json({ token, expiresIn: TOKEN_TTL_SECONDS, user: toUser(row) });
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/auth/me -> 200 | 401
router.get('/me', async (req, res, next) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return sendError(req, res, 401, 'UNAUTHORIZED', 'Token gerekli');

    let payload;
    try {
      payload = jwt.verify(token, JWT_SECRET);
    } catch {
      return sendError(req, res, 401, 'UNAUTHORIZED', 'Token geçersiz veya süresi dolmuş');
    }

    const result = await pool.query('SELECT * FROM users WHERE id = $1', [payload.sub]);
    if (!result.rows[0]) return sendError(req, res, 401, 'UNAUTHORIZED', 'Kullanıcı bulunamadı');
    res.json(toUser(result.rows[0]));
  } catch (err) {
    next(err);
  }
});

module.exports = { router, sendError };
