// Arayüz SADECE gateway'e konuşur (ödev şartı). Tüm istekler bu tek fonksiyondan geçer.
const GATEWAY = import.meta.env.VITE_GATEWAY_URL || 'http://localhost:8080';

// Token tarayıcıda saklanır; sayfa yenilense de oturum açık kalır.
export const auth = {
  get token() { return localStorage.getItem('token'); },
  get user() { const u = localStorage.getItem('user'); return u ? JSON.parse(u) : null; },
  save(token, user) { localStorage.setItem('token', token); localStorage.setItem('user', JSON.stringify(user)); },
  clear() { localStorage.removeItem('token'); localStorage.removeItem('user'); },
};

// Servislerin tek tip hata biçimi { error: { code, message, correlationId } } burada yakalanır.
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message || `İstek başarısız (${status})`);
    this.status = status;
    this.code = body?.error?.code;
    this.correlationId = body?.error?.correlationId; // hata bildirirken loglarda aramak için
  }
}

export async function api(method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
  let res;
  try {
    res = await fetch(GATEWAY + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    // Gateway kapalıysa tarayıcı İngilizce "Failed to fetch" verir; kullanıcıya Türkçe açıklama gösterelim
    throw new ApiError(0, { error: { message: 'Sunucuya ulaşılamadı. Gateway (localhost:8080) çalışıyor mu?' } });
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 401 && auth.token) {
    // Token süresi doldu (1 saat): girişe dön
    auth.clear();
    window.location.reload();
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// Para ve enerji biçimleri (Türkçe)
export const tl = (x) => (x == null ? '-' : `${Number(x).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`);
export const kwh = (x) => `${Number(x || 0).toLocaleString('tr-TR', { minimumFractionDigits: 3, maximumFractionDigits: 3 })} kWh`;
export const dt = (x) => (x ? new Date(x).toLocaleString('tr-TR') : '-');
