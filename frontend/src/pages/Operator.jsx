// Operatör paneli: (1) tüm oturumlar + demo kesinti üretme, (2) istasyon yönetimi.
// Bu uçlar gateway'de sadece OPERATOR rolüne açık; sürücü denerse 403 alır.
import { useEffect, useState } from 'react';
import { api, tl, kwh, dt } from '../api';
import { STATUS_TR, REASON_TR, SagaCircuit, Receipt } from './Sessions.jsx';

const INTERRUPTS = [
  ['POWER_OUTAGE', 'Elektrik kesintisi'],
  ['CABLE_UNPLUGGED', 'Kablo çıkarıldı'],
  ['CONNECTOR_FAULT', 'Soket arızası'],
  ['HEARTBEAT_TIMEOUT', 'Bağlantı kopsun (30 sn)'],
];

// ---------- 1) Tüm oturumlar ----------
function AllSessions({ notify }) {
  const [list, setList] = useState([]);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState(null);

  const load = () => api('GET', `/api/v1/sessions${filter ? `?status=${filter}` : ''}`).then(setList).catch(() => {});
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [filter]);

  async function interrupt(id, reason) {
    try {
      await api('POST', `/api/v1/sessions/${id}/interrupt`, { reason });
      notify(`Kesinti komutu gönderildi: ${REASON_TR[reason]}. Simülatör olayı üretecek.`);
      load();
    } catch (e) { notify(e.message); }
  }

  async function toggle(id) {
    if (open?.id === id) return setOpen(null);
    setOpen(await api('GET', `/api/v2/sessions/${id}`));
  }

  const charging = list.filter((s) => s.status === 'CHARGING').length;

  return (
    <>
      <div className="tools">
        <label className="field"><span className="label">Durum filtresi</span>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">Hepsi</option>
            {Object.entries(STATUS_TR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <div className="legend label"><span style={{ color: 'var(--volt)' }}>● {charging} şarj sürüyor</span><span>3 sn'de bir yenilenir</span></div>
      </div>

      {list.length === 0 && <p className="empty">Oturum yok.</p>}
      {list.map((s) => (
        <div key={s.id} className={`row ${open?.id === s.id ? 'open' : ''}`}>
          <button className="row-head op-row" onClick={() => toggle(s.id)}>
            <span className="num small muted">{dt(s.createdAt)}</span>
            <span className="num small copy" title="Oturum ID'sini kopyala (Grafana'da izini aramak için)"
              onClick={(e) => { e.stopPropagation(); navigator.clipboard?.writeText(s.id); notify(`Oturum ID kopyalandı: ${s.id}`); }}>
              {s.id.slice(0, 8)} ⧉
            </span>
            <span className={`chip ${s.status}`}>{STATUS_TR[s.status]}</span>
            <span className="small muted">{s.stopReason ? REASON_TR[s.stopReason] : s.failureReason || ''}</span>
            <span className="num">{kwh(s.energyKwh)}</span>
            <span className="num"><b>{s.amount != null ? tl(s.amount) : '—'}</b></span>
          </button>
          {s.status === 'CHARGING' && (
            <div className="interrupts">
              <span className="label">Kesinti üret →</span>
              {INTERRUPTS.map(([k, t]) => <button key={k} className="btn danger" onClick={() => interrupt(s.id, k)}>{t}</button>)}
            </div>
          )}
          {open?.id === s.id && (
            <div className="row-body">
              <SagaCircuit steps={open.sagaSteps} status={open.status} />
              <Receipt s={open} />
            </div>
          )}
        </div>
      ))}
    </>
  );
}

// ---------- 2) İstasyon yönetimi ----------
function StationAdmin({ notify }) {
  const [cities, setCities] = useState([]);
  const [city, setCity] = useState('');
  const [stations, setStations] = useState([]);
  const [form, setForm] = useState({ name: '', address: '', city: '', operator: '' });
  const [edit, setEdit] = useState(null); // tarife/soket düzenlenen istasyon id

  useEffect(() => { api('GET', '/api/v1/cities').then((c) => setCities(c.sort((a, b) => a.city.localeCompare(b.city, 'tr')))); }, []);
  const load = () => city && api('GET', `/api/v1/stations?city=${encodeURIComponent(city)}`).then(setStations);
  useEffect(() => { load(); }, [city]);

  async function addStation(e) {
    e.preventDefault();
    try {
      await api('POST', '/api/v1/stations', form);
      notify('İstasyon eklendi. Fiyatını ve soketlerini girmeyi unutma.');
      setForm({ name: '', address: '', city: form.city, operator: '' });
      if (form.city === city) load(); else setCity(form.city);
    } catch (err) { notify(err.message); }
  }

  async function setStatus(c, status) {
    try { await api('PATCH', `/api/v1/connectors/${c.id}/status`, { status }); load(); }
    catch (err) { notify(err.message); } // ör. 409: şarj sürerken arızaya alınamaz
  }

  return (
    <div className="admin">
      <form className="card-form" onSubmit={addStation}>
        <span className="label">Yeni istasyon</span>
        <label className="field"><span className="label">Ad</span><input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label className="field"><span className="label">Adres</span><input required value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} /></label>
        <label className="field"><span className="label">İl</span><input required list="iller" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></label>
        <datalist id="iller">{cities.map((c) => <option key={c.city} value={c.city} />)}</datalist>
        <label className="field"><span className="label">Operatör</span><input value={form.operator} onChange={(e) => setForm({ ...form, operator: e.target.value })} /></label>
        <button className="btn solid">+ Ekle</button>
      </form>

      <div>
        <div className="tools">
          <label className="field"><span className="label">İl</span>
            <select value={city} onChange={(e) => setCity(e.target.value)}>
              <option value="">Seç…</option>
              {cities.map((c) => <option key={c.city} value={c.city}>{c.city} ({c.stationCount})</option>)}
            </select>
          </label>
        </div>
        {stations.map((s) => (
          <div className="admin-st" key={s.id}>
            <div className="admin-st-head">
              <div>
                <div className="row-name">{s.name}</div>
                <div className="small muted">{s.operator} · AC {tl(s.tariff?.acPricePerKwh)} · DC {tl(s.tariff?.dcPricePerKwh)}</div>
              </div>
              <button className="btn" onClick={() => setEdit(edit === s.id ? null : s.id)}>{edit === s.id ? 'Kapat' : 'Düzenle'}</button>
            </div>
            <div className="chips">
              {s.connectors.map((c) => (
                <span key={c.id} className={`mini ${c.status}`}>
                  {c.code} · {c.type} {c.powerKw}kW · {STATUS_TR[c.status] || c.status}
                  {c.status === 'AVAILABLE' && <button onClick={() => setStatus(c, 'FAULTED')} title="Arızaya al">⚠</button>}
                  {c.status === 'FAULTED' && <button onClick={() => setStatus(c, 'AVAILABLE')} title="Onarıldı">✓</button>}
                </span>
              ))}
            </div>
            {edit === s.id && <StationEdit s={s} notify={notify} onSaved={load} />}
          </div>
        ))}
      </div>
    </div>
  );
}

function StationEdit({ s, notify, onSaved }) {
  const t = s.tariff || {};
  const [tf, setTf] = useState({ acPricePerKwh: t.acPricePerKwh ?? 0, dcPricePerKwh: t.dcPricePerKwh ?? 0, idleFeePerMinute: t.idleFeePerMinute ?? 0, idleGraceMinutes: t.idleGraceMinutes ?? 10 });
  const [cf, setCf] = useState({ code: '', type: 'TYPE2', powerKw: 22 });
  const num = (setter, obj, k) => (e) => setter({ ...obj, [k]: e.target.value });

  async function saveTariff(e) {
    e.preventDefault();
    try {
      await api('PUT', `/api/v1/stations/${s.id}/tariff`, {
        acPricePerKwh: Number(tf.acPricePerKwh), dcPricePerKwh: Number(tf.dcPricePerKwh),
        idleFeePerMinute: Number(tf.idleFeePerMinute), idleGraceMinutes: Number(tf.idleGraceMinutes),
      });
      notify('Yeni tarife kaydedildi. Süren oturumlar eski fiyattan devam eder (tarife fotoğrafı).');
      onSaved();
    } catch (err) { notify(err.message); }
  }
  async function addConnector(e) {
    e.preventDefault();
    try { await api('POST', `/api/v1/stations/${s.id}/connectors`, { ...cf, powerKw: Number(cf.powerKw) }); notify('Soket eklendi.'); onSaved(); }
    catch (err) { notify(err.message); } // ör. 409 DUPLICATE_CODE
  }

  return (
    <div className="edit">
      <form onSubmit={saveTariff} className="inline">
        <span className="label">Tarife (TL)</span>
        <label className="field"><span className="label">AC /kWh</span><input type="number" step="0.01" min="0" value={tf.acPricePerKwh} onChange={num(setTf, tf, 'acPricePerKwh')} /></label>
        <label className="field"><span className="label">DC /kWh</span><input type="number" step="0.01" min="0" value={tf.dcPricePerKwh} onChange={num(setTf, tf, 'dcPricePerKwh')} /></label>
        <label className="field"><span className="label">İşgaliye /dk</span><input type="number" step="0.01" min="0" value={tf.idleFeePerMinute} onChange={num(setTf, tf, 'idleFeePerMinute')} /></label>
        <label className="field"><span className="label">Ücretsiz dk</span><input type="number" min="0" value={tf.idleGraceMinutes} onChange={num(setTf, tf, 'idleGraceMinutes')} /></label>
        <button className="btn solid">Kaydet</button>
      </form>
      <form onSubmit={addConnector} className="inline">
        <span className="label">Yeni soket</span>
        <label className="field"><span className="label">Kod</span><input required value={cf.code} onChange={num(setCf, cf, 'code')} placeholder="C3" /></label>
        <label className="field"><span className="label">Tip</span>
          <select value={cf.type} onChange={num(setCf, cf, 'type')}><option>TYPE2</option><option>CCS2</option><option>CHADEMO</option></select>
        </label>
        <label className="field"><span className="label">Güç kW</span><input type="number" min="1" value={cf.powerKw} onChange={num(setCf, cf, 'powerKw')} /></label>
        <button className="btn">+ Soket</button>
      </form>
      <p className="note">Başlatma ücreti alanı bilerek yok: EPDK, 23.03.2026 değişikliğiyle başlatma bedelini yasakladı; sadece TL/kWh ve ilan edilmiş işgaliye bedeli alınabilir.</p>
    </div>
  );
}

export default function Operator({ notify }) {
  const [tab, setTab] = useState('sessions');
  return (
    <main className="page">
      <div className="page-head">
        <h1 className="display">Kontrol <em>odası</em></h1>
        <div className="switch">
          <button className={tab === 'sessions' ? 'on' : ''} onClick={() => setTab('sessions')}>Oturumlar</button>
          <button className={tab === 'stations' ? 'on' : ''} onClick={() => setTab('stations')}>İstasyon yönetimi</button>
        </div>
      </div>
      {tab === 'sessions' ? <AllSessions notify={notify} /> : <StationAdmin notify={notify} />}
    </main>
  );
}
