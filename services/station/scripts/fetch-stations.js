// Marmara Bölgesi'ndeki gerçek şarj istasyonlarını Open Charge Map'in açık veri dışa aktarımından
// (ocm-export) çekip seed/stations.json dosyasına yazar. Bir kez, kendi bilgisayarımızda çalıştırılır;
// oluşan JSON dosyası repoya eklenir. API anahtarı GEREKMEZ.
//
// Kaynak: https://github.com/openchargemap/ocm-export  (data/TR klasörü, her istasyon bir dosya)
// Bu, openchargemap.org'daki canlı verinin Open Charge Map tarafından yayımlanan kopyasıdır.
//
// Kullanım (PowerShell, proje kök klasöründe):
//   node services/station/scripts/fetch-stations.js
const fs = require('fs');
const path = require('path');

const REPO = 'https://api.github.com/repos/openchargemap/ocm-export';
const RAW_URL = 'https://raw.githubusercontent.com/openchargemap/ocm-export/main/data/TR/';
const PARALLEL = 16; // aynı anda kaç dosya indirilecek
const ACCESS_DATE = new Date().toISOString().slice(0, 10);
const HEADERS = { 'User-Agent': 'sarj-istasyonu-proje' };

// Marmara Bölgesi'nin 11 ili, plaka kodlarıyla. Türkiye'de posta kodunun ilk iki hanesi plaka kodudur.
const MARMARA = {
  10: 'Balıkesir', 11: 'Bilecik', 16: 'Bursa', 17: 'Çanakkale', 22: 'Edirne', 34: 'İstanbul',
  39: 'Kırklareli', 41: 'Kocaeli', 54: 'Sakarya', 59: 'Tekirdağ', 77: 'Yalova',
};
// Bölgenin kabaca sınırları (enlem/boylam). "Bursa Caddesi, Ankara" gibi yanlış eşleşmeleri eler.
const BOX = { latMin: 39.0, latMax: 42.2, lonMin: 25.6, lonMax: 31.0 };

// Sadece ticari kullanıma da açık lisanslı veri sağlayıcıları (Open Charge Map referencedata.json)
const PROVIDERS = {
  1: 'Open Charge Map katkıcıları (CC BY 4.0)',
  34: 'Toger.co (CC0)',
  42: 'Otopriz (CC0)',
};

// Open Charge Map soket tipi numaraları -> bizim tiplerimiz (OpenAPI: CCS2, TYPE2, CHADEMO)
const TYPE_MAP = {
  33: 'CCS2',    // CCS (Type 2)
  25: 'TYPE2',   // Type 2 (Socket Only)
  1036: 'TYPE2', // Type 2 (Tethered Connector)
  2: 'CHADEMO',
};

// Resmi operatör tarifeleri (elle topladığımız dosya)
const TARIFFS = require('../seed/operator-tariffs.json');
const byOperator = new Map(TARIFFS.operators.map((o) => [o.ocmOperatorId, o]));

// Medyan: sayıları sırala, ortadakini al (çift sayıda ise ortadaki ikisinin ortalaması)
function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
// Eksik fiyatlar için AC ve DC ayrı gruplarda medyan (literatür: gruba göre medyan).
// Güç sınıfına göre ayırmıyoruz: sadece ZES güce göre fiyat yayımlıyor, gruplar tek değere düşerdi.
const MEDIAN = {
  ac: median(TARIFFS.operators.map((o) => o.ac)),
  dc: median(TARIFFS.operators.map((o) => o.dc)),
};

// Bir istasyonun tarifesini bulur: operatörün resmi fiyatı varsa onu, yoksa medyanı kullanır.
// İşgaliye bedeli ancak ilan edilmişse alınabilir (EPDK); ilan edilmemişse 0.
function tariffFor(operatorId, connectors) {
  const op = byOperator.get(operatorId);
  if (!op) {
    return {
      acPricePerKwh: MEDIAN.ac, dcPricePerKwh: MEDIAN.dc,
      idleFeePerMinute: 0, idleGraceMinutes: 0,
      priceSource: `doldurulmuş: ${TARIFFS.operators.length} resmi tarifenin AC/DC medyanı`,
    };
  }
  // ZES gibi: 180 kW ve üstü DC soketi olan istasyonda yüksek güç fiyatı
  const highPower = op.dcHighPower && connectors.some((c) => c.type !== 'TYPE2' && c.powerKw >= op.dcHighPower.minKw);
  return {
    acPricePerKwh: op.ac,
    dcPricePerKwh: highPower ? op.dcHighPower.price : op.dc,
    idleFeePerMinute: op.idleFeePerMinute, idleGraceMinutes: op.idleGraceMinutes,
    priceSource: `resmi tarife: ${op.name} (${op.source}, erişim ${TARIFFS.accessDate})`,
  };
}

// Operatör numarası -> adı; main() içinde Open Charge Map referans verisinden doldurulur
const operatorNames = new Map();

async function getJson(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      if (!res.ok) throw new Error(`${url} -> ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt >= 3) throw err; // ağ hatasında 3 kez dene
    }
  }
}

// İstasyonun hangi Marmara ilinde olduğunu bulur; Marmara'da değilse null döner.
function findProvince(a) {
  if (!(a.Latitude >= BOX.latMin && a.Latitude <= BOX.latMax && a.Longitude >= BOX.lonMin && a.Longitude <= BOX.lonMax)) {
    return null;
  }
  const pc = String(a.Postcode || '').match(/\b(\d{2})\d{3}\b/);
  if (pc) return MARMARA[Number(pc[1])] || null; // posta kodu varsa ona güven
  const text = [a.StateOrProvince, a.Town, a.AddressLine1, a.AddressLine2, a.Title]
    .filter(Boolean).join(' ').toLocaleLowerCase('tr');
  return Object.values(MARMARA).find((p) => text.includes(p.toLocaleLowerCase('tr'))) || null;
}

// Bir Open Charge Map kaydını bizim seed biçimimize çevirir; uygun değilse null döner.
function toSeed(p) {
  const a = p.AddressInfo || {};
  if (!PROVIDERS[p.DataProviderID] || !a.Title || !a.AddressLine1) return null;
  const city = findProvince(a);
  if (!city) return null;

  const connectors = [];
  for (const c of p.Connections || []) {
    const type = TYPE_MAP[c.ConnectionTypeID];
    if (!type || !c.PowerKW) continue; // desteklemediğimiz tip veya gücü bilinmiyor
    const qty = Math.min(c.Quantity || 1, 2);
    for (let i = 0; i < qty && connectors.length < 4; i++) {
      connectors.push({ code: `${type === 'TYPE2' ? 'AC' : 'DC'}${connectors.length + 1}`, type, powerKw: c.PowerKW });
    }
  }
  if (connectors.length === 0) return null;

  return {
    name: a.Title.trim(),
    operator: operatorNames.get(p.OperatorID) || 'Bilinmeyen operatör',
    address: [a.AddressLine1, a.Town].filter(Boolean).join(', '),
    city,
    latitude: a.Latitude,
    longitude: a.Longitude,
    source: `Open Charge Map, OCM #${p.ID}, ${PROVIDERS[p.DataProviderID]}, erişim ${ACCESS_DATE}`,
    tariff: tariffFor(p.OperatorID, connectors),
    connectors,
  };
}

async function main() {
  // Operatör numarası -> adı (Open Charge Map referans verisi)
  const ref = await getJson('https://raw.githubusercontent.com/openchargemap/ocm-export/main/data/referencedata.json');
  for (const o of ref.Operators) operatorNames.set(o.ID, o.Title);

  // 1) Türkiye klasöründeki TÜM dosyaların listesi (git ağacı; klasör listesi 1000 ile sınırlı olduğu için)
  const dataDir = await getJson(`${REPO}/contents/data`);
  const tr = dataDir.find((d) => d.name === 'TR');
  const tree = await getJson(`${REPO}/git/trees/${tr.sha}`);
  const names = tree.tree.map((t) => t.path);
  console.log(`Türkiye'de ${names.length} istasyon kaydı var. İndiriliyor (1-2 dakika sürebilir)...`);

  // 2) Dosyaları aynı anda 16'şar indir, Marmara'dakileri seç
  const chosen = [];
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < names.length) {
      const name = names[next++];
      const seed = toSeed(await getJson(RAW_URL + name));
      if (seed) chosen.push(seed);
      if (++done % 250 === 0) console.log(`  ${done}/${names.length} dosya okundu`);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));

  // 3) İl ve ada göre sırala, dosyaya yaz, il bazında özet göster
  chosen.sort((x, y) => x.city.localeCompare(y.city, 'tr') || x.name.localeCompare(y.name, 'tr'));
  const out = path.join(__dirname, '..', 'seed', 'stations.json');
  fs.writeFileSync(out, JSON.stringify(chosen, null, 2) + '\n', 'utf8');

  const perCity = {};
  for (const s of chosen) perCity[s.city] = (perCity[s.city] || 0) + 1;
  console.log(`\nMarmara Bölgesi'nden ${chosen.length} istasyon yazıldı: ${out}`);
  for (const [city, n] of Object.entries(perCity)) console.log(`  ${city}: ${n}`);
  const official = chosen.filter((s) => s.tariff.priceSource.startsWith('resmi')).length;
  console.log(`Fiyat: ${official} istasyon resmi tarife, ${chosen.length - official} istasyon AC/DC medyanı (doldurulmuş)`);
}

main().catch((err) => {
  console.error('Hata:', err.message);
  process.exit(1);
});
