// Postman v2.1 koleksiyonunu üretir (elle JSON yazmaktan daha okunur). Çalıştırma: node tests/postman/make-collection.cjs tests/postman
const fs = require('fs');
const out = process.argv[2];

const j = (o) => JSON.stringify(o, null, 2);
const lines = (s) => s.trim().split('\n');

function req(name, method, path, { body, auth = null, test = '', pre = '', desc = '' } = {}) {
  const header = [{ key: 'Content-Type', value: 'application/json' }];
  if (auth) header.push({ key: 'Authorization', value: `Bearer {{${auth}}}` });
  const event = [];
  if (pre) event.push({ listen: 'prerequest', script: { type: 'text/javascript', exec: lines(pre) } });
  if (test) event.push({ listen: 'test', script: { type: 'text/javascript', exec: lines(test) } });
  const raw = `{{baseUrl}}${path}`;
  return {
    name,
    event,
    request: {
      method,
      header,
      description: desc,
      ...(body !== undefined ? { body: { mode: 'raw', raw: typeof body === 'string' ? body : j(body) } } : {}),
      url: { raw, host: ['{{baseUrl}}'], path: path.replace(/^\//, '').split('?')[0].split('/'),
        ...(path.includes('?') ? { query: path.split('?')[1].split('&').map((q) => ({ key: q.split('=')[0], value: q.split('=')[1] })) } : {}) },
    },
  };
}

// Bir oturumun istenen duruma gelmesini bekler: aynı isteği 2 sn arayla tekrar çalıştırır (en fazla 30 kez).
// Saga ve faturalama RabbitMQ üzerinden ASENKRON çalıştığı için bu bekleme gerekiyor.
function waitFor(name, sessionVar, tokenVar, targets, extraTests = '') {
  const key = `${sessionVar}_${targets.join('_')}_try`;
  return req(name, 'GET', `/api/v2/sessions/{{${sessionVar}}}`, {
    auth: tokenVar,
    pre: `
// Asenkron akış: ilk denemeden sonra her denemede 2 sn bekle
const n = Number(pm.environment.get('${key}') || 0);
if (n > 0) setTimeout(() => {}, 2000);
`,
    test: `
const targets = ${JSON.stringify(targets)};
const s = pm.response.json();
const n = Number(pm.environment.get('${key}') || 0);
if (!targets.includes(s.status) && n < 30) {
  pm.environment.set('${key}', n + 1);
  pm.execution.setNextRequest(pm.info.requestName); // aynı isteği tekrar çalıştır
} else {
  pm.environment.unset('${key}');
  pm.test('Oturum beklenen duruma geldi (' + targets.join(' / ') + '), şu an: ' + s.status, () => {
    pm.expect(targets).to.include(s.status);
  });
${extraTests.trim().split('\n').map((l) => '  ' + l).join('\n')}
}
`,
  });
}

const errFormat = `
pm.test('Tek tip hata formatı: { error: { code, message, correlationId } }', () => {
  const e = pm.response.json().error;
  pm.expect(e).to.have.all.keys('code', 'message', 'correlationId');
  pm.expect(e.correlationId).to.eql(pm.response.headers.get('X-Correlation-Id'));
});`;

const collection = {
  info: {
    name: 'Şarj İstasyonu API – uçtan uca testler',
    description: 'Ödevdeki test vakaları: başarılı şarj, geçersiz soket (400), tokensız (401), sürücü operatör ucunda (403), yetersiz bakiye telafisi, yarıda kesilen oturumun kısmi faturası. Tüm istekler API Gateway üzerinden (baseUrl). Çalıştırma: npx newman run tests/postman/sarj-istasyonu.postman_collection.json -e tests/postman/local.postman_environment.json',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  item: [
    {
      name: '0. Hazırlık: kullanıcılar ve boş AC soket',
      item: [
        req('Sağlık kontrolü (gateway)', 'GET', '/health', { test: `
pm.test('Gateway ayakta (200)', () => pm.response.to.have.status(200));` }),
        req('Sürücü kaydı', 'POST', '/api/v1/auth/register', {
          pre: `
// Her çalıştırmada benzersiz e-posta (testler tekrar çalıştırılabilsin)
const t = Date.now();
pm.environment.set('driverEmail', 'surucu' + t + '@test.local');
pm.environment.set('poorEmail', 'bakiyesiz' + t + '@test.local');`,
          body: '{ "email": "{{driverEmail}}", "password": "test1234", "fullName": "Test Sürücü" }',
          test: `
pm.test('201 Created', () => pm.response.to.have.status(201));
pm.test('Yeni kullanıcının rolü DRIVER', () => pm.expect(pm.response.json().role).to.eql('DRIVER'));
pm.test('Şifre cevapta yok', () => pm.expect(pm.response.json()).to.not.have.property('password'));` }),
        req('Sürücü girişi', 'POST', '/api/v1/auth/login', {
          body: '{ "email": "{{driverEmail}}", "password": "test1234" }',
          test: `
pm.test('200 ve JWT', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().token).to.be.a('string'); });
pm.environment.set('driverToken', pm.response.json().token);` }),
        req('Bakiyesiz sürücü kaydı', 'POST', '/api/v1/auth/register', {
          body: '{ "email": "{{poorEmail}}", "password": "test1234", "fullName": "Bakiyesiz Sürücü" }',
          test: `pm.test('201 Created', () => pm.response.to.have.status(201));` }),
        req('Bakiyesiz sürücü girişi', 'POST', '/api/v1/auth/login', {
          body: '{ "email": "{{poorEmail}}", "password": "test1234" }',
          test: `
pm.test('200', () => pm.response.to.have.status(200));
pm.environment.set('poorToken', pm.response.json().token);` }),
        req('Operatör girişi (seed hesabı)', 'POST', '/api/v1/auth/login', {
          body: '{ "email": "{{operatorEmail}}", "password": "{{operatorPassword}}" }',
          test: `
pm.test('200 ve rol OPERATOR', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().user.role).to.eql('OPERATOR'); });
pm.environment.set('operatorToken', pm.response.json().token);` }),
        req('Yanlış şifre → 401', 'POST', '/api/v1/auth/login', {
          body: '{ "email": "{{driverEmail}}", "password": "yanlis-sifre" }',
          test: `
pm.test('401 Unauthorized', () => pm.response.to.have.status(401));${errFormat}` }),
        req('Boş AC soketleri bul (Bursa)', 'GET', '/api/v1/stations?city=Bursa', {
          auth: 'driverToken',
          desc: 'Ön provizyon = 68 kWh x fiyat. AC (~10 TL/kWh) soket seçilir ki 1000 TL bakiye provizyona yetsin.',
          test: `
pm.test('200 ve istasyon listesi', () => { pm.response.to.have.status(200); pm.expect(pm.response.json()).to.be.an('array').that.is.not.empty; });
const free = [];
pm.response.json().forEach((s) => s.connectors.forEach((c) => {
  if (c.type === 'TYPE2' && c.status === 'AVAILABLE' && s.tariff && s.tariff.acPricePerKwh <= 14) free.push(c.id);
}));
pm.test('En az 3 boş AC soket var', () => pm.expect(free.length).to.be.at.least(3));
pm.environment.set('connectorA', free[0]);
pm.environment.set('connectorB', free[1]);
pm.environment.set('connectorC', free[2]);` }),
      ],
    },
    {
      name: '1. Tokensız istek → 401',
      item: [
        req('Token olmadan oturum listesi', 'GET', '/api/v1/sessions', { test: `
pm.test('401 Unauthorized', () => pm.response.to.have.status(401));
pm.test('Hata kodu UNAUTHORIZED', () => pm.expect(pm.response.json().error.code).to.eql('UNAUTHORIZED'));${errFormat}` }),
      ],
    },
    {
      name: '2. Sürücü operatör ucunda → 403',
      item: [
        req('Sürücü istasyon eklemeye çalışır', 'POST', '/api/v1/stations', {
          auth: 'driverToken',
          body: { name: 'Yetkisiz istasyon', address: 'Test', city: 'Yalova' },
          test: `
pm.test('403 Forbidden', () => pm.response.to.have.status(403));
pm.test('Hata kodu FORBIDDEN', () => pm.expect(pm.response.json().error.code).to.eql('FORBIDDEN'));${errFormat}` }),
        req('Sürücü kesinti üretmeye çalışır', 'POST', '/api/v1/sessions/00000000-0000-0000-0000-000000000000/interrupt', {
          auth: 'driverToken', body: { reason: 'POWER_OUTAGE' },
          test: `pm.test('403 Forbidden', () => pm.response.to.have.status(403));` }),
      ],
    },
    {
      name: '3. Geçersiz soket → 400',
      item: [
        req('connectorId UUID değil', 'POST', '/api/v1/sessions', {
          auth: 'driverToken', body: { connectorId: 'soket-123' },
          test: `
pm.test('400 Bad Request', () => pm.response.to.have.status(400));
pm.test('Hata kodu VALIDATION_ERROR', () => pm.expect(pm.response.json().error.code).to.eql('VALIDATION_ERROR'));${errFormat}` }),
        req('Var olmayan soket → 404', 'POST', '/api/v1/sessions', {
          auth: 'driverToken', body: { connectorId: '00000000-0000-4000-8000-000000000000' },
          test: `pm.test('404 Not Found', () => pm.response.to.have.status(404));` }),
      ],
    },
    {
      name: '4. Cüzdan ve MASAK sınırı',
      item: [
        req('1000 TL yükle', 'POST', '/api/v1/wallet/top-up', {
          auth: 'driverToken', body: { amount: 1000 },
          test: `
pm.test('200 ve bakiye 1000', () => { pm.response.to.have.status(200); pm.expect(pm.response.json().balance).to.eql(1000); });` }),
        req('6000 TL yükle → MASAK sınırı (5.500 TL)', 'POST', '/api/v1/wallet/top-up', {
          auth: 'driverToken', body: { amount: 6000 },
          test: `
pm.test('400 Bad Request', () => pm.response.to.have.status(400));
pm.test('Hata kodu EMONEY_LIMIT_EXCEEDED', () => pm.expect(pm.response.json().error.code).to.eql('EMONEY_LIMIT_EXCEEDED'));` }),
      ],
    },
    {
      name: '5. Başarılı şarj (Saga: soket → provizyon → başlat → durdur → fatura)',
      item: [
        req('Başarılı şarj: şarjı başlat', 'POST', '/api/v1/sessions', {
          auth: 'driverToken', body: '{ "connectorId": "{{connectorA}}" }',
          test: `
pm.test('202 Accepted (Saga asenkron başladı)', () => pm.response.to.have.status(202));
pm.test('Location başlığı var', () => pm.expect(pm.response.headers.get('Location')).to.include('/api/v1/sessions/'));
pm.environment.set('sessionOk', pm.response.json().id);` }),
        waitFor('Başarılı şarj: CHARGING olana kadar bekle', 'sessionOk', 'driverToken', ['CHARGING'], `
pm.test('Saga ileri adımlarının üçü de başarılı', () => {
  const ok = s.sagaSteps.filter((x) => x.result === 'SUCCEEDED').map((x) => x.step);
  pm.expect(ok).to.include.members(['RESERVE_CONNECTOR', 'PLACE_HOLD', 'START_CHARGING']);
});`),
        req('Başarılı şarj: birkaç ölçüm gelsin (6 sn)', 'GET', '/health', { pre: `setTimeout(() => {}, 6000);`, test: `pm.test('bekleme tamam', () => true);` }),
        req('Aynı sürücü ikinci şarj → 409', 'POST', '/api/v1/sessions', {
          auth: 'driverToken', body: '{ "connectorId": "{{connectorB}}" }',
          test: `
pm.test('409 Conflict: kullanıcı başına tek aktif oturum', () => pm.response.to.have.status(409));
pm.test('Hata kodu ACTIVE_SESSION_EXISTS', () => pm.expect(pm.response.json().error.code).to.eql('ACTIVE_SESSION_EXISTS'));` }),
        req('Şarjı durdur', 'POST', '/api/v1/sessions/{{sessionOk}}/stop', {
          auth: 'driverToken',
          test: `pm.test('202 Accepted', () => pm.response.to.have.status(202));` }),
        waitFor('Başarılı şarj: BILLED olana kadar bekle', 'sessionOk', 'driverToken', ['BILLED'], `
pm.test('Durma nedeni DRIVER_STOP', () => pm.expect(s.stopReason).to.eql('DRIVER_STOP'));
pm.test('Enerji > 0 ve tutar > 0', () => { pm.expect(s.energyKwh).to.be.above(0); pm.expect(s.amount).to.be.above(0); });
pm.test('Fatura = enerji x tarife (kuruş yuvarlama)', () => {
  pm.expect(s.costBreakdown.energyCost).to.be.closeTo(s.energyKwh * s.tariffSnapshot.pricePerKwh, 0.02);
});
pm.test('Provizyonun kalanı iade edildi', () => {
  pm.expect(s.costBreakdown.refundedAmount).to.be.closeTo(s.costBreakdown.holdAmount - s.amount, 0.01);
});`),
        req('v1: sadece kWh + tutar', 'GET', '/api/v1/sessions/{{sessionOk}}', {
          auth: 'driverToken',
          test: `
const s = pm.response.json();
pm.test('200', () => pm.response.to.have.status(200));
pm.test('v1 energyKwh ve amount döner', () => { pm.expect(s).to.have.property('energyKwh'); pm.expect(s).to.have.property('amount'); });
pm.test('v1 maliyet kırılımı ve zaman çizelgesi DÖNMEZ', () => { pm.expect(s).to.not.have.property('costBreakdown'); pm.expect(s).to.not.have.property('meterTimeline'); });` }),
        req('v2: maliyet kırılımı + ölçüm zaman çizelgesi', 'GET', '/api/v2/sessions/{{sessionOk}}', {
          auth: 'driverToken',
          test: `
const s = pm.response.json();
pm.test('v2 costBreakdown döner', () => pm.expect(s.costBreakdown).to.include.keys('energyCost', 'total', 'holdAmount', 'refundedAmount'));
pm.test('v2 meterTimeline sıra numarasıyla artan', () => {
  pm.expect(s.meterTimeline.length).to.be.at.least(2);
  const seq = s.meterTimeline.map((m) => m.seqNo);
  pm.expect(seq).to.eql([...seq].sort((a, b) => a - b));
});` }),
        req('Fatura billing-service\'te', 'GET', '/api/v1/invoices?sessionId={{sessionOk}}', {
          auth: 'driverToken',
          test: `
const inv = pm.response.json()[0];
pm.test('Fatura numarası INV-YYYY-NNNNNN', () => pm.expect(inv.invoiceNo).to.match(/^INV-\\d{4}-\\d{6}$/));
pm.test('Fatura durumu PAID', () => pm.expect(inv.status).to.eql('PAID'));` }),
      ],
    },
    {
      name: '6. Yetersiz bakiye → telafi (soket serbest bırakılır)',
      item: [
        req('Bakiyesiz sürücü şarj başlatır', 'POST', '/api/v1/sessions', {
          auth: 'poorToken', body: '{ "connectorId": "{{connectorB}}" }',
          test: `
pm.test('202 Accepted (hata asenkron Saga içinde çıkacak)', () => pm.response.to.have.status(202));
pm.environment.set('sessionPoor', pm.response.json().id);` }),
        waitFor('Telafi: CANCELLED olana kadar bekle', 'sessionPoor', 'poorToken', ['CANCELLED'], `
const step = (k, r) => s.sagaSteps.some((x) => x.step === k && x.result === r);
pm.test('1. adım soket ayırma başarılı', () => pm.expect(step('RESERVE_CONNECTOR', 'SUCCEEDED')).to.be.true);
pm.test('2. adım provizyon BAŞARISIZ (yetersiz bakiye)', () => pm.expect(step('PLACE_HOLD', 'FAILED')).to.be.true);
pm.test('Telafi: soket serbest bırakıldı (COMPENSATED)', () => pm.expect(step('RELEASE_CONNECTOR', 'COMPENSATED')).to.be.true);
pm.test('Şarj hiç başlamadı', () => pm.expect(step('START_CHARGING', 'SUCCEEDED')).to.be.false);`),
        req('Soket tekrar AVAILABLE', 'GET', '/api/v1/connectors/{{connectorB}}', {
          auth: 'poorToken',
          pre: `setTimeout(() => {}, 1500); // station.release mesajının işlenmesi için kısa bekleme`,
          test: `pm.test('Telafi sonrası soket boş', () => pm.expect(pm.response.json().status).to.eql('AVAILABLE'));` }),
      ],
    },
    {
      name: '7. Yarıda kesilen oturum → kısmi fatura',
      item: [
        req('Kesinti: şarjı başlat', 'POST', '/api/v1/sessions', {
          auth: 'driverToken', body: '{ "connectorId": "{{connectorC}}" }',
          test: `
pm.test('202 Accepted', () => pm.response.to.have.status(202));
pm.environment.set('sessionCut', pm.response.json().id);` }),
        waitFor('Kesinti: CHARGING olana kadar bekle', 'sessionCut', 'driverToken', ['CHARGING']),
        req('Kesinti: birkaç ölçüm gelsin (6 sn)', 'GET', '/health', { pre: `setTimeout(() => {}, 6000);`, test: `pm.test('bekleme tamam', () => true);` }),
        req('Geçersiz kesinti nedeni → 400', 'POST', '/api/v1/sessions/{{sessionCut}}/interrupt', {
          auth: 'operatorToken', body: { reason: 'UZAYLILAR' },
          test: `pm.test('400 Bad Request', () => pm.response.to.have.status(400));` }),
        req('Operatör elektrik kesintisi üretir', 'POST', '/api/v1/sessions/{{sessionCut}}/interrupt', {
          auth: 'operatorToken', body: { reason: 'POWER_OUTAGE' },
          test: `pm.test('202 Accepted', () => pm.response.to.have.status(202));` }),
        waitFor('Kesinti: BILLED olana kadar bekle (geç ölçüm bekleme dahil)', 'sessionCut', 'driverToken', ['BILLED'], `
pm.test('Durma nedeni POWER_OUTAGE', () => pm.expect(s.stopReason).to.eql('POWER_OUTAGE'));
pm.test('Sadece verilen enerji ücretlendirildi (> 0)', () => { pm.expect(s.energyKwh).to.be.above(0); pm.expect(s.amount).to.be.above(0); });
pm.test('İstasyon kaynaklı kesinti: işgaliye alınmadı', () => pm.expect(s.costBreakdown.idleCost).to.eql(0));
pm.test('Kesintiden sonra gelen geç ölçüm (offline) faturaya dahil', () => pm.expect(s.meterTimeline.some((m) => m.offline)).to.be.true);
pm.test('Kısmi tutar = enerji x tarife', () => pm.expect(s.costBreakdown.energyCost).to.be.closeTo(s.energyKwh * s.tariffSnapshot.pricePerKwh, 0.02));`),
      ],
    },
  ],
};

fs.writeFileSync(`${out}/sarj-istasyonu.postman_collection.json`, j(collection) + '\n');
fs.writeFileSync(`${out}/local.postman_environment.json`, j({
  name: 'local (docker compose)',
  values: [
    { key: 'baseUrl', value: 'http://localhost:8080', enabled: true },
    { key: 'operatorEmail', value: 'operator@sarj.local', enabled: true },
    { key: 'operatorPassword', value: 'operator123', enabled: true },
  ],
}) + '\n');
console.log('ok');
