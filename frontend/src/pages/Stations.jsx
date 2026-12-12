// İstasyon listesi: önce il seçilir (530 istasyonu tek ekrana dökmemek için), sonra istasyonlar ve soketleri.
// Her sokette tip (AC/DC), güç, durum ve O SOKETE ait kWh fiyatı görünür (EPDK ilan şartı [13]).
import { useEffect, useMemo, useState } from 'react';
import { api, tl } from '../api';
import { googleNav, geoUri, osmEmbed, osmLink } from '../nav';

const STATUS_TR = { AVAILABLE: 'Boş', RESERVED: 'Ayrıldı', CHARGING: 'Şarjda', FAULTED: 'Arızalı' };
const kind = (type) => (type === 'TYPE2' ? 'AC' : 'DC'); // Type 2 = AC; CCS2 / CHAdeMO = DC

export default function Stations({ user, notify, onStarted }) {
  const [cities, setCities] = useState([]);
  const [city, setCity] = useState(null);
  const [stations, setStations] = useState(null);
  const [q, setQ] = useState('');
  const [onlyFree, setOnlyFree] = useState(false);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [mapOpen, setMapOpen] = useState(null); // konum paneli açık olan istasyon

  // İl listesi (istasyon sayısıyla); Türkçe alfabeye göre sıralı
  useEffect(() => {
    api('GET', '/api/v1/cities').then((c) => {
      const sorted = [...c].sort((a, b) => a.city.localeCompare(b.city, 'tr'));
      setCities(sorted);
      setCity(sorted.find((x) => x.city === 'İstanbul')?.city || sorted[0]?.city);
    });
  }, []);

  const load = () => city && api('GET', `/api/v1/stations?city=${encodeURIComponent(city)}`).then(setStations);
  useEffect(() => { setStations(null); load(); }, [city]);

  const shown = useMemo(() => (stations || [])
    .filter((s) => (s.name + ' ' + (s.address || '') + ' ' + (s.operator || '')).toLocaleLowerCase('tr').includes(q.toLocaleLowerCase('tr')))
    .filter((s) => !onlyFree || s.connectors.some((c) => c.status === 'AVAILABLE')), [stations, q, onlyFree]);

  async function start(connector) {
    setError(null); setBusy(connector.id);
    try {
      await api('POST', '/api/v1/sessions', { connectorId: connector.id });
      notify('Şarj isteği alındı. Adımları canlı ekrandan izleyebilirsin.');
      onStarted();
    } catch (err) {
      setError(err);
      load();
    } finally {
      setBusy(null);
    }
  }

  return (
    <main className="page">
      <div className="page-head">
        <h1 className="display">İstasyon<em>lar</em></h1>
        <div className="meta">
          <div className="label">Kaynak</div>
          <div className="small muted">Open Charge Map (CC BY 4.0 / CC0) · fiyatlar operatörlerin resmi sitelerinden</div>
        </div>
      </div>

      <div className="cities">
        {cities.map((c) => (
          <button key={c.city} className={c.city === city ? 'on' : ''} onClick={() => setCity(c.city)}>
            <span className="name">{c.city}</span>
            <span className="count">{c.stationCount} istasyon</span>
          </button>
        ))}
      </div>

      <div className="tools">
        <label className="field"><span className="label">Ara: ad, adres, operatör</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ör. ZES, Kadıköy…" />
        </label>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }} className="label">
          <input type="checkbox" checked={onlyFree} onChange={(e) => setOnlyFree(e.target.checked)} /> sadece boş soketi olanlar
        </label>
        <div className="legend label">
          <span><i className="sw" style={{ background: 'var(--ac)' }} /> AC</span>
          <span><i className="sw" style={{ background: 'var(--volt)' }} /> DC</span>
          <span style={{ color: 'var(--volt)' }}>≈ medyanla doldurulmuş fiyat</span>
        </div>
      </div>

      {error && (
        <p className="error">{error.message}<span className="cid">korelasyon: {error.correlationId}</span></p>
      )}

      {!stations && <p className="empty">Yükleniyor…</p>}
      {stations && shown.length === 0 && <p className="empty">Bu filtreye uyan istasyon yok.</p>}

      {shown.map((s, i) => {
        const t = s.tariff;
        const filled = t?.priceSource?.startsWith('doldurulmuş');
        return (
          <article className="station" key={s.id} style={{ animationDelay: `${Math.min(i, 12) * 30}ms` }}>
            <div className="idx">{String(i + 1).padStart(3, '0')}</div>
            <div>
              <h3>{s.name}</h3>
              <div><span className="op">{s.operator || 'Bilinmeyen operatör'}</span>
                <button className="addr" onClick={() => setMapOpen(mapOpen === s.id ? null : s.id)} title="Konumu göster">
                  📍 {s.address} <span className="label">{mapOpen === s.id ? 'kapat' : 'konum / yol tarifi'}</span>
                </button>
              </div>
              {mapOpen === s.id && (
                <div className="loc">
                  <iframe title={`${s.name} konumu`} src={osmEmbed(s.latitude, s.longitude)} loading="lazy" />
                  <div className="loc-side">
                    <span className="label">Koordinat (Open Charge Map)</span>
                    <span className="num">{s.latitude.toFixed(5)}, {s.longitude.toFixed(5)}</span>
                    <a className="btn volt" href={googleNav(s.latitude, s.longitude)} target="_blank" rel="noreferrer">▲ Navigasyonu başlat</a>
                    <a className="btn" href={geoUri(s.latitude, s.longitude, s.name)}>Araç / telefon navigasyonu (geo:)</a>
                    <a className="small muted" href={osmLink(s.latitude, s.longitude)} target="_blank" rel="noreferrer">OpenStreetMap'te büyük aç ↗</a>
                  </div>
                </div>
              )}
              {t && (
                <>
                  <div className="prices">
                    <div><span className="label">AC</span><span className="num">{tl(t.acPricePerKwh)}<span className="small muted">/kWh</span></span></div>
                    <div><span className="label">DC</span><span className="num">{tl(t.dcPricePerKwh)}<span className="small muted">/kWh</span></span></div>
                    {t.idleFeePerMinute > 0 && (
                      <div><span className="label">İşgaliye</span><span className="num">{tl(t.idleFeePerMinute)}<span className="small muted">/dk · {t.idleGraceMinutes} dk sonra</span></span></div>
                    )}
                  </div>
                  <div className={`src ${filled ? 'filled' : ''}`} title={t.priceSource}>
                    {filled ? 'Resmi fiyat bulunamadı: 11 operatörün AC/DC medyanı' : t.priceSource?.split('(')[0]}
                  </div>
                </>
              )}
            </div>
            <div className="plugs">
              {s.connectors.map((c) => (
                <div className={`plug ${c.status}`} key={c.id}>
                  <span className={`type ${kind(c.type)}`}>{kind(c.type)}<br />{c.type === 'TYPE2' ? 'T2' : c.type === 'CCS2' ? 'CCS' : 'CHA'}</span>
                  <div>
                    <div className="kw">{c.powerKw} kW</div>
                    <div className="st">● {STATUS_TR[c.status]}</div>
                  </div>
                  {user.role === 'DRIVER' && (
                    <button className="btn volt" disabled={c.status !== 'AVAILABLE' || busy} onClick={() => start(c)}>
                      {busy === c.id ? '…' : 'Şarj et'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </article>
        );
      })}
    </main>
  );
}
