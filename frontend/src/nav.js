// Navigasyon bağlantıları: istasyonun GERÇEK koordinatları (Open Charge Map) navigasyon uygulamasına verilir.
// Biz rota hesaplamıyoruz; standart bağlantılarla aracın/telefonun navigasyonunu açıyoruz.

// 1) Google Maps URLs (resmi): https://developers.google.com/maps/documentation/urls/get-started
//    api=1 zorunlu, destination = "enlem,boylam", travelmode=driving, dir_action=navigate -> doğrudan sesli navigasyon.
//    Android Auto ve Apple CarPlay'de Google Maps açık telefondan araç ekranına yansır.
export const googleNav = (lat, lon) =>
  `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=driving&dir_action=navigate`;

// 2) geo URI (IETF RFC 5870): https://www.rfc-editor.org/rfc/rfc5870
//    Android'de cihazdaki varsayılan navigasyon uygulamasını (Google Maps, Yandex, Waze, aracın kendi sistemi) açar.
export const geoUri = (lat, lon, name) => `geo:${lat},${lon}?q=${lat},${lon}(${encodeURIComponent(name)})`;

// 3) Sayfa içi küçük harita: OpenStreetMap gömme (ODbL) https://www.openstreetmap.org/copyright
export const osmEmbed = (lat, lon) => {
  const d = 0.006; // ~600 m çevre
  return `https://www.openstreetmap.org/export/embed.html?bbox=${lon - d},${lat - d},${lon + d},${lat + d}&layer=mapnik&marker=${lat},${lon}`;
};
export const osmLink = (lat, lon) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
