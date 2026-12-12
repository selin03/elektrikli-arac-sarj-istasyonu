// Ana çerçeve: üst çubuk (marka, menü, cüzdan, çıkış) ve sayfa seçimi.
// Ek bir yönlendirme kütüphanesi kullanmıyoruz; hangi sayfanın açık olduğu basit bir state.
import { useEffect, useState } from 'react';
import { api, auth, tl } from './api';
import Login from './pages/Login.jsx';
import Stations from './pages/Stations.jsx';
import Wallet from './pages/Wallet.jsx';
import Sessions from './pages/Sessions.jsx';
import Operator from './pages/Operator.jsx';

export default function App() {
  const [user, setUser] = useState(auth.user);
  const [page, setPage] = useState('stations');
  const [wallet, setWallet] = useState(null);
  const [walletOpen, setWalletOpen] = useState(false);
  const [toast, setToast] = useState(null);
  const isDriver = user?.role === 'DRIVER';

  // Bildirim: 4 sn görünür
  const notify = (text) => { setToast(text); setTimeout(() => setToast(null), 4000); };

  async function refreshWallet() {
    if (isDriver) setWallet(await api('GET', '/api/v1/wallet').catch(() => null));
  }
  useEffect(() => { refreshWallet(); }, [user]);

  if (!user) return <Login onLogin={(u) => { setUser(u); setPage(u.role === 'OPERATOR' ? 'operator' : 'stations'); }} />;

  const tabs = isDriver
    ? [['stations', 'İstasyonlar'], ['history', 'Şarjlarım']]
    : [['operator', 'Operatör'], ['stations', 'İstasyonlar']];

  return (
    <>
      <header className="bar">
        <div className="brand"><span className="display">ak<em>ı</em>m/</span><span className="pulse" /></div>
        <nav className="nav">
          {tabs.map(([k, t]) => (
            <button key={k} className={page === k ? 'on' : ''} onClick={() => setPage(k)}>{t}</button>
          ))}
        </nav>
        <div className="who">
          {isDriver && (
            <button className="wallet" onClick={() => setWalletOpen(true)} title="Cüzdan">
              <span className="label">Bakiye</span>
              <span className="num">{wallet ? tl(wallet.balance) : '…'}</span>
            </button>
          )}
          <span className="label">{user.fullName} · {user.role === 'DRIVER' ? 'sürücü' : 'operatör'}</span>
          <button className="logout" onClick={() => { auth.clear(); setUser(null); }}>Çıkış</button>
        </div>
      </header>

      {isDriver && wallet?.debt > 0 && (
        <div className="debt" onClick={() => setWalletOpen(true)}>
          Ödenmemiş borç kaydın var: <b className="num">{tl(wallet.debt)}</b> (bir şarjın tahsilatı bakiyeden tam alınamadı). Cüzdanı aç →
        </div>
      )}
      {page === 'stations' && <Stations user={user} notify={notify} onStarted={() => { refreshWallet(); setPage('history'); }} />}
      {page === 'history' && <Sessions notify={notify} onWallet={refreshWallet} />}
      {page === 'operator' && <Operator notify={notify} />}

      {walletOpen && <Wallet wallet={wallet} onClose={() => setWalletOpen(false)} onChange={refreshWallet} />}
      {toast && <div className="toast">{toast}</div>}
    </>
  );
}
