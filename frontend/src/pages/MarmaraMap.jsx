// Giriş ekranındaki harita: 530 gerçek istasyon kendi koordinatına nokta olarak çizilir.
// Kıyı çizgisi yok; Marmara'nın şeklini istasyonların kendisi ortaya çıkarır.
// Veri scripts/make-map.cjs ile seed dosyasından üretildi (Open Charge Map, CC BY 4.0).
// Aynı yerdeki istasyonlar tek noktada toplanır (make-map.cjs); noktanın içindeki sayı kaç istasyon olduğunu gösterir.
// Etkileşim: noktaya tıkla -> o noktadaki istasyon(lar)ın kartı; il adına tıkla -> o il öne çıkar.
import { useRef, useState } from 'react';
import map from '../data/marmara.json';
import { tl } from '../api';
import { googleNav } from '../nav';

// Her 37. DC istasyonu "şu an şarj oluyor" gibi nabız atar (sadece görsel efekt)
const pulsing = new Set(map.groups.filter((g) => g.dc).filter((_, i) => i % 17 === 0));
// nokta yarıçapı: istasyon sayısıyla (alan orantılı) büyür
const radius = (g) => (g.dc ? 5.5 : 4) * Math.sqrt(g.stations.length);

export default function MarmaraMap() {
  const [picked, setPicked] = useState(null); // tıklanan nokta (bir veya birkaç istasyon)
  const [city, setCity] = useState(null);     // öne çıkarılan il
  const [pos, setPos] = useState({ x: 0, y: 0 }); // kartın konumu (harita kutusuna göre, px)
  const wrap = useRef(null);

  // Kartı tıklanan noktanın yanında aç; harita kutusunun dışına taşmasın
  function open(g, e) {
    e.stopPropagation();
    const box = wrap.current.getBoundingClientRect();
    const W = 360, H = 300;
    let x = e.clientX - box.left + 18, y = e.clientY - box.top - 40;
    if (x + W > box.width) x = e.clientX - box.left - W - 18; // sağa sığmıyorsa sola aç
    y = Math.max(0, Math.min(y, box.height - H));
    setPos({ x: Math.max(0, x), y });
    setPicked(g);
  }

  // Sürükleme: kartın başlığından tutup taşı
  function drag(e) {
    const start = { mx: e.clientX, my: e.clientY, ...pos };
    const move = (ev) => setPos({ x: start.x + ev.clientX - start.mx, y: start.y + ev.clientY - start.my });
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  return (
    <div className="map-wrap" ref={wrap}>
      <svg className="map" viewBox={`-40 -20 ${map.width + 80} ${map.height + 40}`} role="img"
        aria-label="Marmara Bölgesi'ndeki 530 şarj istasyonunun haritası" onClick={() => { setPicked(null); setCity(null); }}>
        <defs>
          <radialGradient id="sea" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#1d4ed8" stopOpacity=".35" />
            <stop offset="100%" stopColor="#1d4ed8" stopOpacity="0" />
          </radialGradient>
        </defs>
        {/* enlem / boylam ızgarası */}
        {Array.from({ length: 12 }, (_, i) => <line key={'v' + i} x1={i * 100} y1={-20} x2={i * 100} y2={map.height + 20} className="grid" />)}
        {Array.from({ length: 9 }, (_, i) => <line key={'h' + i} x1={-40} y1={i * 100} x2={map.width + 40} y2={i * 100} className="grid" />)}

        {/* denizlerin üstünde hafif mavi parıltı */}
        {map.seas.map((s) => <ellipse key={'g' + s.name} cx={s.at[0]} cy={s.at[1] - 10} rx="230" ry="90" fill="url(#sea)" />)}
        {map.seas.map((s) => <text key={s.name} x={s.at[0]} y={s.at[1]} className="sea">{s.name}</text>)}

        {map.groups.map((g, i) => {
          const city0 = g.stations[0].city;
          const dim = city && city0 !== city;
          const n = g.stations.length;
          const rr = radius(g);
          return (
            <g key={i} style={{ animationDelay: `${(i % 60) * 18}ms` }} className={`pt ${dim ? 'dim' : ''}`}>
              {pulsing.has(g) && !dim && <circle cx={g.x} cy={g.y} r={rr + 10} className="ring" />}
              {picked === g && <circle cx={g.x} cy={g.y} r={rr + 8} className="picked" />}
              <circle cx={g.x} cy={g.y} r={rr} className={g.dc ? 'dc' : 'ac'} />
              {n > 1 && <text x={g.x} y={g.y} className="n">{n}</text>}
              {/* görünmez büyük daire: küçük noktaya tıklamayı kolaylaştırır */}
              <circle cx={g.x} cy={g.y} r={Math.max(rr, 10)} className="hit" onClick={(e) => open(g, e)} />
            </g>
          );
        })}

        {map.cities.map((c) => (
          <g key={c.name} transform={`translate(${c.x} ${c.y})`} className={`city ${city === c.name ? 'on' : ''}`}
            onClick={(e) => { e.stopPropagation(); setCity(city === c.name ? null : c.name); setPicked(null); }}>
            <text y={-16} className="cname">{c.name}</text>
            <text y={-16} dy={22} className="ccount">{c.count}</text>
          </g>
        ))}
      </svg>

      {picked && (
        <div className="pin-card" style={{ left: pos.x, top: pos.y }}>
          <div className="pin-head" onPointerDown={drag} title="Sürükleyerek taşı">
            <span className="label">⠿ {picked.stations.length > 1 ? `Bu noktada ${picked.stations.length} istasyon` : picked.stations[0].city}</span>
            <button className="x" onPointerDown={(e) => e.stopPropagation()} onClick={() => setPicked(null)} aria-label="Kapat">✕</button>
          </div>
          <div className="pin-list">
            {picked.stations.map((st, i) => (
              <div key={i} className="pin-item">
                <span className="op">{st.operator}</span>
                <h4>{st.name}</h4>
                <div className="small muted">{st.address}</div>
                <div className="pin-prices">
                  <div><span className="label">AC</span><b className="num" style={{ color: 'var(--ac)' }}>{tl(st.ac)}</b></div>
                  <div><span className="label">DC</span><b className="num" style={{ color: 'var(--volt)' }}>{tl(st.dcPrice)}</b></div>
                </div>
                <div className="pin-plugs">
                  {st.plugs.map((t, j) => <span key={j} className={t.startsWith('DC') ? 'dc' : 'ac'}>{t}</span>)}
                </div>
                <a className="pin-nav" href={googleNav(st.lat, st.lon)} target="_blank" rel="noreferrer">▲ Yol tarifi al</a>
              </div>
            ))}
          </div>
          <div className="small">Şarj etmek için giriş yap →</div>
        </div>
      )}
      {!picked && <div className="map-hint label">{city ? `${city} öne çıkarıldı · tekrar tıkla` : 'Bir noktaya ya da il adına tıkla'}</div>}
    </div>
  );
}
