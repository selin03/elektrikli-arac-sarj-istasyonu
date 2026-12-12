// Giriş / kayıt. Sol yarı poster (projenin kimliği), sağ yarı form.
// Kayıt olan herkes DRIVER olur; operatör hesabı hazır gelir (seed).
import { useState } from 'react';
import { api, auth } from '../api';
import MarmaraMap from './MarmaraMap.jsx';

export default function Login({ onLogin }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [form, setForm] = useState({ email: '', password: '', fullName: '' });
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [showPw, setShowPw] = useState(false); // şifreyi göster / gizle
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setError(null); setInfo(null); setBusy(true);
    try {
      if (mode === 'register') {
        await api('POST', '/api/v1/auth/register', form);
        setInfo('Kayıt tamam. Şimdi giriş yapabilirsiniz.');
        setMode('login');
      } else {
        const r = await api('POST', '/api/v1/auth/login', { email: form.email, password: form.password });
        auth.save(r.token, r.user);
        onLogin(r.user);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <section className="poster">
        <div className="poster-top">
          <h1 className="display">ak<em>ı</em>m/</h1>
          <div className="label">Marmara şarj ağı<br />11 il · 530 istasyon</div>
        </div>
        <MarmaraMap />
        <div className="facts">
          <div><span className="num">530</span><span className="label">gerçek istasyon</span></div>
          <div><span className="num">11</span><span className="label">il</span></div>
          <div><span className="num">11</span><span className="label">operatör tarifesi</span></div>
          <div className="legend-map label">
            <span><i className="sw" style={{ background: 'var(--ac)', borderRadius: '50%' }} /> AC</span>
            <span><i className="sw" style={{ background: 'var(--volt)', borderRadius: '50%' }} /> DC (hızlı)</span>
          </div>
        </div>
        <div className="small muted">Konumlar: Open Charge Map (CC BY 4.0)</div>
      </section>

      <form className="form" onSubmit={submit}>
        <div className="switch">
          <button type="button" className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>Giriş</button>
          <button type="button" className={mode === 'register' ? 'on' : ''} onClick={() => setMode('register')}>Kayıt</button>
        </div>
        <h2 className="display">{mode === 'login' ? <>Tekrar <em>hoş geldin.</em></> : <>Şarja <em>başla.</em></>}</h2>
        {mode === 'register' && (
          <label className="field"><span className="label">Ad soyad</span><input value={form.fullName} onChange={set('fullName')} required /></label>
        )}
        <label className="field"><span className="label">E-posta</span><input type="email" value={form.email} onChange={set('email')} required /></label>
        <label className="field"><span className="label">Şifre {mode === 'register' && '(en az 6 karakter)'}</span>
          <div className="pw">
            <input type={showPw ? 'text' : 'password'} value={form.password} onChange={set('password')} minLength={6} required />
            <button type="button" onClick={() => setShowPw(!showPw)} aria-label={showPw ? 'Şifreyi gizle' : 'Şifreyi göster'}>
              {showPw ? 'Gizle' : 'Göster'}
            </button>
          </div>
        </label>
        {error && <p className="error">{error}</p>}
        {info && <p className="ok">{info}</p>}
        <div><button className="btn solid" disabled={busy}>{mode === 'login' ? 'Giriş yap →' : 'Kayıt ol →'}</button></div>
        {mode === 'login' && (
          <div className="hint" onClick={() => setForm({ ...form, email: 'operator@sarj.local', password: 'operator123' })}>
            Demo operatör hesabını doldur: operator@sarj.local
          </div>
        )}
      </form>
    </div>
  );
}
