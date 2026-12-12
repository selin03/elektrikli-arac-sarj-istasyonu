// Cüzdan çekmecesi: bakiye, bloke, borç, simüle bakiye yükleme ve hareket dökümü.
import { useEffect, useState } from 'react';
import { api, tl, dt } from '../api';

const TX = {
  TOP_UP: ['Bakiye yükleme', 'plus'],
  HOLD_PLACED: ['Ön provizyon bloke', 'minus'],
  HOLD_CANCELLED: ['Provizyon iptal (telafi)', 'plus'],
  CAPTURED: ['Tahsilat', 'minus'],
  RELEASED: ['Kalan provizyon iadesi', 'plus'],
};

export default function Wallet({ wallet, onClose, onChange }) {
  const [txs, setTxs] = useState([]);
  const [amount, setAmount] = useState('');
  const [error, setError] = useState(null);

  const load = () => api('GET', '/api/v1/wallet/transactions').then(setTxs).catch(() => {});
  useEffect(() => { load(); }, []);

  async function topUp(value) {
    setError(null);
    try {
      await api('POST', '/api/v1/wallet/top-up', { amount: Number(value) });
      setAmount('');
      await onChange();
      await load();
    } catch (err) {
      setError(err.message); // ör. MASAK sınırı: "En fazla ... TL yükleyebilirsiniz"
    }
  }

  return (
    <>
      <div className="drawer-bg" onClick={onClose} />
      <aside className="drawer">
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span className="label">Cüzdan</span>
          <button className="btn" onClick={onClose}>Kapat ✕</button>
        </div>
        <div>
          <span className="label">Kullanılabilir bakiye</span>
          <div className="big">{wallet ? tl(wallet.balance) : '…'}</div>
        </div>
        {wallet && (
          <div className="kv">
            <span>Bloke (süren şarj)</span><span className="num">{tl(wallet.heldAmount)}</span>
            <span>Borç</span><span className="num" style={{ color: wallet.debt > 0 ? 'var(--bad)' : undefined }}>{tl(wallet.debt)}</span>
          </div>
        )}

        <div style={{ display: 'grid', gap: 12 }}>
          <span className="label">Bakiye yükle · simülasyon</span>
          <div className="chips">
            {[250, 500, 1000, 2000].map((v) => <button key={v} onClick={() => topUp(v)}>+{v} TL</button>)}
          </div>
          <form style={{ display: 'flex', gap: 10, alignItems: 'end' }} onSubmit={(e) => { e.preventDefault(); topUp(amount); }}>
            <label className="field" style={{ flex: 1 }}><span className="label">Tutar (TL)</span>
              <input type="number" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <button className="btn solid">Yükle</button>
          </form>
          {error && <p className="error">{error}</p>}
          <p className="note">
            Demo amaçlıdır, gerçek ödeme alınmaz. Gerçek sistemde kart bilgisi bize hiç gelmez; ödeme kuruluşu
            alır (PCI DSS). Aylık yükleme + bakiye sınırı 5.500 TL (MASAK, RG 23.09.2026/33379).
          </p>
        </div>

        <div>
          <span className="label">Hareketler</span>
          {txs.length === 0 && <p className="muted">Henüz hareket yok.</p>}
          {txs.map((t) => (
            <div className="tx" key={t.id}>
              <span className="t">{TX[t.type]?.[0] || t.type}</span>
              <span className={`a ${TX[t.type]?.[1]}`}>{TX[t.type]?.[1] === 'plus' ? '+' : '−'}{tl(t.amount)}</span>
              <span className="d">{dt(t.createdAt)}</span>
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}
