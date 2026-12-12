// Durumsuz fatura hesabı: aynı girdi -> her zaman aynı çıktı. Veritabanı yok, hiçbir şey saklanmaz.
// Kurallar functions/calculate-invoice/openapi.yaml ve analiz.md 6. bölümdedir.

// Bu bitişlerde işgaliye bedeli alınmaz:
//  - istasyon kaynaklı: POWER_OUTAGE, CONNECTOR_FAULT, HEARTBEAT_TIMEOUT
//  - sistem kaynaklı: OUT_OF_CREDIT (bakiye bitti, şarjı sistem durdurdu)
const NO_IDLE_FEE = ['POWER_OUTAGE', 'CONNECTOR_FAULT', 'HEARTBEAT_TIMEOUT', 'OUT_OF_CREDIT'];
const FREE_LIMIT_WH = 100; // 0,1 kWh altı ücretsiz [10]

const round2 = (x) => Math.round(x * 100) / 100; // kuruşa yuvarla

// tariff: oturum başındaki tarifenin kopyası (tariffSnapshot) [11].
// pricePerKwh, station-service'in soket tipine göre seçtiği fiyattır (AC veya DC).
function calculate({ energyWh, idleMinutes = 0, stopReason, tariff }) {
  const energyKwh = energyWh / 1000;
  const currency = tariff.currency || 'TRY';

  // Kural 2: çok az enerji -> ücretsiz
  if (energyWh < FREE_LIMIT_WH) {
    return {
      status: 'FREE', energyKwh, lines: [], total: 0, currency,
      note: '0,1 kWh altında enerji, ücret alınmadı',
    };
  }

  // Kural 1: enerji bedeli; faturada kWh ayrı satırda gösterilir [13]
  const lines = [{
    type: 'ENERGY', quantity: energyKwh, unit: 'kWh', unitPrice: tariff.pricePerKwh,
    amount: round2(energyKwh * tariff.pricePerKwh),
    description: `${energyKwh} kWh x ${tariff.pricePerKwh} TL`,
  }];

  // Kural 3 ve 4: işgaliye bedeli, sadece sürücü kaynaklı bitişte; dakika yukarı yuvarlanır [9]
  let note = null;
  const idleFee = tariff.idleFeePerMinute || 0;
  const billableMin = Math.max(0, Math.ceil(idleMinutes) - (tariff.idleGraceMinutes || 0));
  if (NO_IDLE_FEE.includes(stopReason)) {
    note = 'İstasyon veya sistem kaynaklı bitiş, işgaliye bedeli alınmadı';
  } else if (billableMin > 0 && idleFee > 0) {
    lines.push({
      type: 'IDLE', quantity: billableMin, unit: 'min', unitPrice: idleFee,
      amount: round2(billableMin * idleFee),
      description: `${billableMin} dk işgaliye x ${idleFee} TL`,
    });
  }

  // Kural 5: sabit/başlatma ücreti satırı yok [13]; toplam = satırların toplamı
  const total = round2(lines.reduce((sum, l) => sum + l.amount, 0));
  return { status: 'CHARGED', energyKwh, lines, total, currency, note };
}

module.exports = { calculate, NO_IDLE_FEE };
