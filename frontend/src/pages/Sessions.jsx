// Sürücünün oturumları: en üstte süren oturum CANLI panel olarak, altında geçmiş oturumlar ve faturaları.
// Canlı panel 2 sn'de bir v2 ucunu okur (polling): anlık kWh, tahmini tutar, Saga adımları, ölçüm grafiği.
import { useEffect, useRef, useState } from 'react';
import { api, tl, kwh, dt } from '../api';

export const STATUS_TR = {
  CREATED: 'Oluşturuldu', CONNECTOR_RESERVED: 'Soket ayrıldı', AUTHORIZED: 'Provizyon alındı', CHARGING: 'Şarj oluyor',
  STOPPING: 'Durduruluyor', COMPLETED: 'Tamamlandı', INTERRUPTED: 'Kesildi', BILLING: 'Faturalanıyor',
  BILLED: 'Faturalandı', CANCELLED: 'İptal (geri alındı)', PAYMENT_FAILED: 'Ödeme alınamadı',
};
export const REASON_TR = {
  DRIVER_STOP: 'Sürücü durdurdu', OUT_OF_CREDIT: 'Provizyon doldu', POWER_OUTAGE: 'Elektrik kesintisi',
  CABLE_UNPLUGGED: 'Kablo çıkarıldı', CONNECTOR_FAULT: 'Soket arızası', HEARTBEAT_TIMEOUT: 'Cihaz bağlantısı koptu (30 sn)',
};
const STEP_TR = {
  RESERVE_CONNECTOR: 'Soketi ayır', PLACE_HOLD: 'Ön provizyon', START_CHARGING: 'Şarjı başlat',
  RELEASE_CONNECTOR: 'Soketi serbest bırak', CANCEL_HOLD: 'Provizyonu iptal et',
};
const INV_TR = { PAID: 'Ödendi', FREE: 'Ücretsiz (< 0,1 kWh)', PAYMENT_FAILED: 'Ödeme alınamadı' };
const ACTIVE = ['CREATED', 'CONNECTOR_RESERVED', 'AUTHORIZED', 'CHARGING', 'STOPPING', 'COMPLETED', 'INTERRUPTED', 'BILLING'];
const FORWARD = ['RESERVE_CONNECTOR', 'PLACE_HOLD', 'START_CHARGING'];

// İstasyon adlarını bir kez çekip sakla (oturumda sadece stationId var)
const stationNames = {};
async function stationName(id) {
  if (!stationNames[id]) stationNames[id] = api('GET', `/api/v1/stations/${id}`).then((s) => s.name).catch(() => 'İstasyon');
  return stationNames[id];
}

// ---------- Saga devresi: ileri adımlar üstte, telafiler altta geri dönen okla ----------
export function SagaCircuit({ steps, status }) {
  const done = Object.fromEntries(steps.filter((s) => FORWARD.includes(s.step)).map((s) => [s.step, s]));
  const comps = steps.filter((s) => s.result === 'COMPENSATED');
  const waiting = FORWARD.find((k) => !done[k]);
  const failed = steps.some((s) => s.result === 'FAILED');
  return (
    <div className="saga">
      <div className="saga-row">
        {FORWARD.map((k, i) => {
          const s = done[k];
          const cls = s ? (s.result === 'SUCCEEDED' ? 'ok' : 'bad') : (!failed && k === waiting && status !== 'CANCELLED' ? 'wait' : 'off');
          return (
            <div key={k} className={`node ${cls}`}>
              <div className="knob">{s ? (s.result === 'SUCCEEDED' ? '✓' : '✕') : i + 1}</div>
              <div className="label">{STEP_TR[k]}</div>
              {s?.message && <div className="small muted">{s.message}</div>}
            </div>
          );
        })}
      </div>
      {comps.length > 0 && (
        <div className="saga-comp">
          <span className="label" style={{ color: 'var(--volt)' }}>↩ Telafi: geri alınan adımlar</span>
          {comps.map((c, i) => (
            <div key={i} className="comp"><span className="num">↩</span> {STEP_TR[c.step]} <span className="muted small">— {c.message}</span></div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- Ölçüm grafiği (v2 meterTimeline): kümülatif kWh merdiveni ----------
function Spark({ timeline }) {
  if (!timeline || timeline.length < 2) return <div className="spark empty-spark label">ölçüm bekleniyor…</div>;
  const base = timeline[0].meterWh;
  const pts = timeline.map((m) => (m.meterWh - base) / 1000);
  const max = Math.max(...pts, 0.001);
  const W = 600, H = 120;
  const x = (i) => (i / (pts.length - 1)) * W;
  const y = (v) => H - (v / max) * (H - 10);
  const d = pts.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <path d={`${d} L${W} ${H} L0 ${H} Z`} className="area" />
      <path d={d} className="line" />
      {timeline.map((m, i) => m.offline && <circle key={i} cx={x(i)} cy={y(pts[i])} r="5" className="late" />)}
    </svg>
  );
}

// ---------- Canlı panel ----------
function Live({ id, onEnd, notify, onWallet }) {
  const [s, setS] = useState(null);
  const [name, setName] = useState('');
  const [err, setErr] = useState(null);
  const ended = useRef(false);
  const lastStatus = useRef(null);

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const x = await api('GET', `/api/v2/sessions/${id}`);
        if (!alive) return;
        setS(x);
        // durum değişince (ör. provizyon bloke edildi) üstteki bakiyeyi güncelle
        if (lastStatus.current !== x.status) { lastStatus.current = x.status; onWallet?.(); }
        if (!name) stationName(x.stationId).then(setName);
        if (!ACTIVE.includes(x.status) && !ended.current) { ended.current = true; onEnd(); }
      } catch (e) { setErr(e.message); }
    };
    tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, [id]);

  if (!s) return <section className="live"><p className="empty">Bağlanıyor…</p></section>;

  const price = s.tariffSnapshot.pricePerKwh;
  const cost = s.amount ?? Math.round(s.energyKwh * price * 100) / 100;
  const hold = s.costBreakdown?.holdAmount ?? null;
  const holdGuess = Math.round(68 * price * 100) / 100; // provizyon = 68 kWh x fiyat
  const pct = Math.min(100, (cost / (hold || holdGuess)) * 100);
  const charging = s.status === 'CHARGING';

  async function stop() {
    try { await api('POST', `/api/v1/sessions/${id}/stop`); notify('Durdurma komutu cihaza gönderildi.'); }
    catch (e) { setErr(e.message); }
  }

  return (
    <section className={`live ${charging ? 'on' : ''}`}>
      <div className="live-head">
        <div>
          <span className="label">{charging ? '● Canlı' : 'Oturum'} · {name}</span>
          <h2 className="display">{STATUS_TR[s.status]}{s.stopReason && <em> · {REASON_TR[s.stopReason]}</em>}</h2>
        </div>
        {charging && <button className="btn solid" onClick={stop}>■ Şarjı durdur</button>}
      </div>

      <div className="meter">
        <div>
          <span className="label">Aktarılan enerji</span>
          <div className="odo num">{s.energyKwh.toLocaleString('tr-TR', { minimumFractionDigits: 3 })}<small>kWh</small></div>
        </div>
        <div>
          <span className="label">{s.amount != null ? 'Tahsil edilen' : 'Tahmini tutar'}</span>
          <div className="odo num volt">{cost.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}<small>TL</small></div>
        </div>
        <div className="small muted" style={{ alignSelf: 'end' }}>
          Tarife (oturum başında sabitlendi): <span className="num">{tl(price)}/kWh</span>
        </div>
      </div>

      <div className="hold">
        <div className="hold-bar"><i style={{ width: `${pct}%` }} /><b style={{ left: '95%' }} title="Bu noktada şarj OUT_OF_CREDIT ile durur" /></div>
        <div className="hold-legend label">
          <span>0</span>
          <span>Ön provizyon {tl(hold || holdGuess)} · %95'te otomatik durur</span>
        </div>
      </div>

      <Spark timeline={s.meterTimeline} />
      {s.meterTimeline?.some((m) => m.offline) && <p className="small" style={{ color: 'var(--volt)' }}>● Kesintiden sonra geç gelen ölçüm faturaya dahil edildi.</p>}

      <SagaCircuit steps={s.sagaSteps} status={s.status} />
      {s.failureReason && <p className="error">Neden: {s.failureReason}</p>}
      {err && <p className="error">{err}</p>}
    </section>
  );
}

// ---------- Fatura fişi (v2 maliyet kırılımı) ----------
export function Receipt({ s }) {
  const b = s.costBreakdown;
  const [inv, setInv] = useState(null);
  // Faturanın kendisi billing-service'te: numarası, durumu, iade dekontu
  useEffect(() => {
    if (b) api('GET', `/api/v1/invoices?sessionId=${s.id}`).then((l) => setInv(l[0] || null)).catch(() => {});
  }, [s.id]);
  if (!b) return null;
  return (
    <div className="receipt">
      <div className="receipt-head">
        <span className="label">Fatura</span>
        <span className="num"><b>{inv?.invoiceNo || '…'}</b></span>
        {inv && <span className={`chip ${inv.status === 'PAID' ? 'BILLED' : inv.status}`}>{INV_TR[inv.status] || inv.status}</span>}
      </div>
      {inv && <div className="small muted">Düzenlenme: {dt(inv.issuedAt)}</div>}
      <div className="kv">
        <span>Enerji · {kwh(b.energyKwh)} × {tl(s.tariffSnapshot.pricePerKwh)}</span><span className="num">{tl(b.energyCost)}</span>
        {b.idleMinutes > 0 && <><span>İşgaliye · {b.idleMinutes} dk</span><span className="num">{tl(b.idleCost)}</span></>}
        <span><b>Toplam</b></span><span className="num"><b>{tl(b.total)}</b></span>
        <span className="muted">Ön provizyon</span><span className="num muted">{tl(b.holdAmount)}</span>
        <span className="muted">İade edilen</span><span className="num plus">+{tl(b.refundedAmount)}</span>
      </div>
      {b.note && <p className="note">{b.note}</p>}
      {inv?.creditNotes?.map((c) => (
        <div key={c.id} className="small">İade dekontu: <span className="num plus">{tl(Math.abs(c.amount))}</span> · {c.reason}</div>
      ))}
    </div>
  );
}

// ---------- Sayfa ----------
export default function Sessions({ notify, onWallet }) {
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);   // açılan geçmiş oturumun v2 detayı
  const [names, setNames] = useState({});

  const load = async () => {
    const l = await api('GET', '/api/v1/sessions');
    setList(l);
    for (const x of l) stationName(x.stationId).then((n) => setNames((p) => ({ ...p, [x.stationId]: n })));
  };
  useEffect(() => { load(); }, []);

  const live = list?.find((x) => ACTIVE.includes(x.status));
  const past = (list || []).filter((x) => x !== live);

  async function toggle(id) {
    if (open?.id === id) return setOpen(null);
    setOpen(await api('GET', `/api/v2/sessions/${id}`));
  }

  return (
    <main className="page">
      <div className="page-head">
        <h1 className="display">Şarj<em>larım</em></h1>
        <div className="meta label">{list ? `${list.length} oturum` : ''}</div>
      </div>

      {live && <Live key={live.id} id={live.id} notify={notify} onWallet={onWallet} onEnd={() => { load(); onWallet(); }} />}

      {list && past.length === 0 && !live && <p className="empty">Henüz şarj yok. İstasyonlardan bir soket seç.</p>}

      {past.length > 0 && <div className="label" style={{ margin: '36px 0 8px' }}>Geçmiş oturumlar ve faturalar</div>}
      {past.map((x) => (
        <div key={x.id} className={`row ${open?.id === x.id ? 'open' : ''}`}>
          <button className="row-head" onClick={() => toggle(x.id)}>
            <span className="num small muted">{dt(x.createdAt)}</span>
            <span className="row-name">{names[x.stationId] || '…'}</span>
            <span className={`chip ${x.status}`}>{STATUS_TR[x.status]}</span>
            <span className="small muted">{x.stopReason ? REASON_TR[x.stopReason] : x.failureReason || ''}</span>
            <span className="num">{kwh(x.energyKwh)}</span>
            <span className="num"><b>{x.amount != null ? tl(x.amount) : '—'}</b></span>
          </button>
          {open?.id === x.id && (
            <div className="row-body">
              <SagaCircuit steps={open.sagaSteps} status={open.status} />
              <Receipt s={open} />
              {open.meterTimeline?.length > 1 && <Spark timeline={open.meterTimeline} />}
            </div>
          )}
        </div>
      ))}
    </main>
  );
}
