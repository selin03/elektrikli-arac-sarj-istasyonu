// Yönlendirme ve yetki kuralları tek yerde.
// Her kural: hangi metot + hangi adres -> hangi servise gider, hangi roller erişebilir.
// roles: null  -> token gerekmez (herkese açık)
// roles: 'ANY' -> giriş yapmış herkes
// roles: [...] -> sadece listedeki roller

const S = {
  auth: process.env.AUTH_URL || 'http://auth-service:3001',
  station: process.env.STATION_URL || 'http://station-service:3002',
  session: process.env.SESSION_URL || 'http://session-service:3003',
  billing: process.env.BILLING_URL || 'http://billing-service:3004',
  telemetry: process.env.TELEMETRY_URL || 'http://telemetry-service:3005',
};

const rules = [
  // auth
  { method: 'POST', path: /^\/api\/v1\/auth\/(register|login)$/, target: S.auth, roles: null },
  { method: 'GET', path: /^\/api\/v1\/auth\/me$/, target: S.auth, roles: 'ANY' },

  // station
  { method: 'GET', path: /^\/api\/v1\/stations(\/.*)?$/, target: S.station, roles: 'ANY' },
  { method: 'POST', path: /^\/api\/v1\/stations(\/.*)?$/, target: S.station, roles: ['OPERATOR'] },
  { method: 'PUT', path: /^\/api\/v1\/stations\/.+$/, target: S.station, roles: ['OPERATOR'] },
  { method: 'GET', path: /^\/api\/v1\/connectors\/[^/]+$/, target: S.station, roles: 'ANY' },
  { method: 'GET', path: /^\/api\/v1\/cities$/, target: S.station, roles: 'ANY' },
  { method: 'PATCH', path: /^\/api\/v1\/connectors\/[^/]+\/status$/, target: S.station, roles: ['OPERATOR'] },

  // session (v1 ve v2)
  { method: 'POST', path: /^\/api\/v1\/sessions$/, target: S.session, roles: ['DRIVER'] },
  { method: 'GET', path: /^\/api\/v1\/sessions(\/[^/]+)?$/, target: S.session, roles: 'ANY' },
  { method: 'GET', path: /^\/api\/v2\/sessions\/[^/]+$/, target: S.session, roles: 'ANY' },
  { method: 'POST', path: /^\/api\/v1\/sessions\/[^/]+\/stop$/, target: S.session, roles: ['DRIVER'] },
  { method: 'POST', path: /^\/api\/v1\/sessions\/[^/]+\/interrupt$/, target: S.session, roles: ['OPERATOR'] },

  // billing
  { method: 'GET', path: /^\/api\/v1\/wallet(\/transactions)?$/, target: S.billing, roles: ['DRIVER'] },
  { method: 'POST', path: /^\/api\/v1\/wallet\/top-up$/, target: S.billing, roles: ['DRIVER'] },
  { method: 'GET', path: /^\/api\/v1\/invoices(\/[^/]+)?$/, target: S.billing, roles: 'ANY' },

  // telemetry
  { method: 'GET', path: /^\/api\/v1\/telemetry\/sessions\/[^/]+\/(energy|readings)$/, target: S.telemetry, roles: ['OPERATOR'] },
];

// İsteğe uyan kuralı bulur. Adres var ama metot yoksa "pathExists" true döner (405 için).
function findRule(method, path) {
  const rule = rules.find((r) => r.method === method && r.path.test(path));
  const pathExists = rules.some((r) => r.path.test(path));
  return { rule, pathExists };
}

module.exports = { findRule };
