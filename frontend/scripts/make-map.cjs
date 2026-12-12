// Giriş ekranındaki Marmara haritasının verisini üretir.
// Kaynak: station-service'in seed dosyası (530 gerçek istasyon, Open Charge Map, CC BY 4.0).
// Çalıştırma (frontend klasöründe): node scripts/make-map.cjs
const fs = require('fs');
const path = require('path');

const stations = JSON.parse(fs.readFileSync(path.join(__dirname, '../../services/station/seed/stations.json'), 'utf8'));

// Basit eşdikdörtgen izdüşüm: boylam farkı cos(enlem) ile daraltılır ki şekil basık görünmesin.
const LON0 = 26.1, LAT1 = 41.85, K = 300;                 // sol kenar, üst kenar, ölçek (px / derece)
const COS = Math.cos((40.5 * Math.PI) / 180);
const xy = (lat, lon) => [Math.round((lon - LON0) * COS * K), Math.round((LAT1 - lat) * K)];

const points = stations.map((s) => {
  const [x, y] = xy(s.latitude, s.longitude);
  const dc = s.connectors.some((c) => c.type !== 'TYPE2') ? 1 : 0;  // DC soketi var mı
  // Tıklanınca gösterilecek kart için özet bilgi
  return {
    x, y, dc, lat: Number(s.latitude.toFixed(6)), lon: Number(s.longitude.toFixed(6)), name: s.name, city: s.city, operator: s.operator || 'Bilinmeyen operatör', address: s.address,
    ac: s.tariff.acPricePerKwh, dcPrice: s.tariff.dcPricePerKwh,
    plugs: s.connectors.map((c) => `${c.type === 'TYPE2' ? 'AC' : 'DC'} ${c.powerKw} kW`),
  };
});

// Üst üste binen noktaları birleştir: aynı yerdeki istasyonlar (ör. aynı otoparkta ayrı kayıtlı AC ve DC
// üniteleri) haritada tek nokta gibi görünüyordu. 6 px'ten yakın olanları bir "grup" yapıyoruz;
// grubun üstünde kaç istasyon olduğu yazar, tıklayınca hepsi listelenir.
const groups = [];
for (const p of points) {
  const g = groups.find((g) => g.city === p.city && Math.hypot(g.x - p.x, g.y - p.y) < 6);
  if (g) { g.stations.push(p); g.dc = g.dc || p.dc; } else groups.push({ x: p.x, y: p.y, dc: p.dc, city: p.city, stations: [p] });
}

// İl etiketi: o ildeki istasyonların ortalama konumu
const byCity = {};
for (const p of points) (byCity[p.city] ||= []).push(p);
const cities = Object.entries(byCity).map(([name, ps]) => ({
  name,
  count: ps.length,
  x: Math.round(ps.reduce((a, p) => a + p.x, 0) / ps.length),
  y: Math.round(ps.reduce((a, p) => a + p.y, 0) / ps.length),
}));

// Deniz adları: gerçek koordinatlara yerleştirilir
const seas = [
  { name: 'Marmara Denizi', at: xy(40.72, 28.05) },
  { name: 'Karadeniz', at: xy(41.55, 29.4) },
];

const W = Math.round((30.85 - LON0) * COS * K);
const H = Math.round((LAT1 - 39.05) * K);
fs.writeFileSync(path.join(__dirname, '../src/data/marmara.json'),
  JSON.stringify({ width: W, height: H, groups: groups.map((g) => ({ x: g.x, y: g.y, dc: g.dc, stations: g.stations.map(({ x, y, dc, ...rest }) => rest) })), cities, seas }));
console.log(`${points.length} istasyon -> ${groups.length} nokta, ${cities.length} il, ${W}x${H}`);
