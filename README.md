# Elektrikli Araç Şarj İstasyonu

**Simüle enerji tüketim olayları; yarıda kesilen oturumun faturalanması**

Servise Dayalı Yazılım Tasarımı dönem projesi.

Marmara Bölgesi'ndeki **530 gerçek şarj istasyonu** (11 il) ve **11 operatörün resmi tarifeleri** üzerinde çalışan, servise dayalı mimariyle geliştirilmiş bir şarj yönetim sistemi:

- Sürücü bir soket seçer, sistem **Saga** ile soketi ayırır, ön provizyon alır ve şarjı başlatır. Adımlardan biri başarısız olursa önceki adımlar **telafi** edilir (geri alınır) ve arayüz bunu gösterir.
- Şarj cihazı simülatörü 5 saniyede bir **enerji ölçüm olayı** (`energy.meter`) üretir.
- Oturum elektrik kesintisi, kablo çıkması, soket arızası ya da 30 sn ölçüm gelmemesiyle **yarıda kesilirse**, kısa bir bekleme ile geç gelen ölçümler de toplanır ve **yalnızca verilen enerji** faturalanır. Provizyonun kalanı iade edilir.

---

## Hızlı başlangıç

Gereken tek şey **Docker Desktop**.

```bash
git clone https://github.com/selin03/elektrikli-arac-sarj-istasyonu.git
cd elektrikli-arac-sarj-istasyonu
docker compose up -d --build
```

İlk kurulum birkaç dakika sürer. Sonra:

| Adres | Ne |
|---|---|
| http://localhost:3000 | **Web arayüzü** |
| http://localhost:8080 | API Gateway (tüm API istekleri buradan) |
| http://localhost:15672 | RabbitMQ yönetim paneli (kullanıcı `ev`, şifre `ev_pass`) |
| http://localhost:3001 | Grafana: merkezi loglar, korelasyon ID ile istek izi |

**Demo hesapları**

| Rol | Nasıl |
|---|---|
| Sürücü (DRIVER) | Giriş ekranında **Kayıt** sekmesinden yeni hesap açın. |
| Operatör (OPERATOR) | `operator@sarj.local` / `operator123`. Giriş ekranındaki kesikli kutuya tıklayınca otomatik dolar. |

> Şifreler yalnızca yerel demo içindir.

**Durdurmak:** `docker compose down`
**Verileri de silip sıfırdan başlamak:** `docker compose down -v`

---

## Demo senaryosu (5 dakika)

1. **Sürücü** olarak kayıt olun ve giriş yapın. Sağ üstteki **Bakiye** → **+1000 TL** ile cüzdana simüle bakiye yükleyin.
2. **İstasyonlar** → bir il seçin → boş bir AC sokette **Şarj et**. *Şarjlarım* ekranında Saga adımları (✓✓✓), artan kWh ve tahmini tutar canlı izlenir.
3. Başka bir tarayıcı penceresinde (gizli sekme) **operatör** olarak girin → **Kontrol odası** → şarj olan oturumda **Elektrik kesintisi**.
4. Sürücü ekranında oturum *Kesildi* olur; birkaç saniye sonra **kısmi fatura** gelir:
   - sadece verilen kWh ücretlendirilir;
   - istasyon kaynaklı olduğu için işgaliye alınmaz;
   - grafikte kesintiden sonra gelen **geç ölçüm** işaretlidir.
5. **Telafi:** bakiyesi 0 olan yeni bir sürücüyle şarj başlatın. Provizyon başarısız olur ve arayüzde **↩ Soketi serbest bırak** telafisi görünür.

---

## Mimari

```
                 ┌──────────────┐
  Tarayıcı ────► │  frontend    │ React (Vite) + nginx, :3000
                 └──────┬───────┘
                        │ yalnızca gateway'e konuşur (REST + JWT)
                 ┌──────▼───────┐
                 │ api-gateway  │ :8080  JWT doğrulama, rol kontrolü, X-Correlation-Id
                 └──┬──┬──┬──┬──┘
       ┌────────────┘  │  │  └──────────────┐
  ┌────▼───┐ ┌─────────▼┐ ┌▼──────────┐ ┌───▼────────┐ ┌───────────┐
  │ auth   │ │ station  │ │ session   │ │ billing    │ │ telemetry │
  │        │ │          │ │ (Saga     │ │            │ │           │
  │        │ │          │ │ orkestr.) │ │            │ │           │
  └───┬────┘ └────┬─────┘ └─────┬─────┘ └──┬───────┬─┘ └─────┬─────┘
   auth-db   station-db   session-db  billing-db  │     telemetry-db
                  │             │          │      │ HTTP      │
                  └─────────────┴──────────┴──┐   ▼           │
                       RabbitMQ (ev.exchange) │ calculate-invoice (serverless, durumsuz)
                  ┌───────────────────────────┴───────────────┘
                  │
           ┌──────▼────────────┐
           │ charger-simulator │  5 sn'de bir energy.meter, kesinti olayları
           └───────────────────┘
```

| Servis | Görev | Kendi veritabanı |
|---|---|---|
| `auth-service` | Kullanıcı, rol (DRIVER/OPERATOR), JWT | auth-db |
| `station-service` | İstasyon, soket, tarife, soket durumu | station-db |
| `session-service` | Oturum yaşam döngüsü, **Saga orkestratörü**, kesinti ve heartbeat algılama | session-db |
| `billing-service` | Cüzdan, ön provizyon, tahsilat, iade, fatura, borç | billing-db |
| `telemetry-service` | Enerji ölçümleri, oturum başına kWh (sıra no ile idempotent) | telemetry-db |
| `charger-simulator` | Şarj cihazı simülasyonu: ölçüm ve kesinti olayları | – |
| `calculate-invoice` | Serverless fatura fonksiyonu (durumsuz, sadece billing çağırır) | – |
| `api-gateway` | Tek giriş noktası | – |
| `frontend` | Web arayüzü | – |

**İletişim**
- **Senkron (REST):** arayüz → gateway → servisler, listelemeler, billing → calculate-invoice.
- **Asenkron (RabbitMQ):** Saga adımları ve telafileri, enerji ölçümleri, kesinti ve faturalama olayları.
  - Topic exchange `ev.exchange`; işlenemeyen mesajlar `ev.dlq` kuyruğuna düşer.
  - Her mesajda `messageId` ve `correlationId` taşınır; tüketiciler idempotenttir.
  - Billing ve session servisleri **transactional outbox** kullanır.

**Saga (session-service orkestre eder)**

| Adım | Başarısız olursa |
|---|---|
| 1. Soket ayır (station) | oturum `CANCELLED` |
| 2. Ön provizyon (billing) | telafi: soketi serbest bırak |
| 3. Şarjı başlat (simülatör) | telafi: provizyonu iptal et + soketi serbest bırak |

**Oturum durumları:** `CREATED → CONNECTOR_RESERVED → AUTHORIZED → CHARGING → (STOPPING → COMPLETED) | INTERRUPTED → BILLING → BILLED`
Yan dallar: `CANCELLED` (telafi), `PAYMENT_FAILED` (tahsilat başarısız, borç kaydı).

---

## API

Her servisin sözleşmesi kodlamadan önce yazıldı (**OpenAPI 3**):

- [services/auth/openapi.yaml](services/auth/openapi.yaml)
- [services/station/openapi.yaml](services/station/openapi.yaml)
- [services/session/openapi.yaml](services/session/openapi.yaml)
- [services/billing/openapi.yaml](services/billing/openapi.yaml)
- [services/telemetry/openapi.yaml](services/telemetry/openapi.yaml)
- [functions/calculate-invoice/openapi.yaml](functions/calculate-invoice/openapi.yaml)

**Tek tip hata biçimi** (tüm servislerde):
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "…", "correlationId": "…" } }
```

**Versiyonlama**
- `GET /api/v1/sessions/{id}`: kWh ve tutar.
- `GET /api/v2/sessions/{id}`: maliyet kırılımı (enerji, işgaliye, provizyon, iade) ve ölçüm zaman çizelgesi (geç gelen ölçümler işaretli).

---

## Testler

[tests/postman/](tests/postman/) klasöründeki Postman koleksiyonu tüm akışı **gateway üzerinden** uçtan uca test eder: 8 bölüm, 69 istek, 86 doğrulama. OpenAPI'deki **25 uç noktanın hepsi** en az bir kez çağrılır.

| Vaka | Beklenen |
|---|---|
| Başarılı şarj | Saga'nın 3 adımı başarılı, fatura = kWh × tarife, provizyonun kalanı iade, v1/v2 farkı |
| Geçersiz soket | **400** `VALIDATION_ERROR` |
| Tokensız istek | **401** + tek tip hata formatı |
| Sürücü operatör ucunda | **403** |
| Yetersiz bakiye | Provizyon başarısız → soket serbest bırakılır (telafi), oturum `CANCELLED` |
| Yarıda kesilen oturum | `POWER_OUTAGE` → kısmi fatura, işgaliye yok, geç ölçüm dahil |
| Diğer uç noktalar | profil, iller, cüzdan, fatura detayı (başkasınınki 404), telemetri (sürücüye 403), istasyon/soket/tarife yönetimi (201, 409, 400) |

Sistem çalışırken yerelde:
```bash
npx newman run tests/postman/sarj-istasyonu.postman_collection.json -e tests/postman/local.postman_environment.json
```

Koleksiyon Postman uygulamasına da **Import** ile alınabilir.

**GitHub Actions** ([.github/workflows/api-tests.yml](.github/workflows/api-tests.yml)) her push'ta sistemi `docker compose` ile kurar ve aynı testleri Newman ile çalıştırır.

---

## Loglama (merkezi: Alloy → Loki → Grafana)

- Her servis stdout'a **JSON** log satırı yazar.
- Gateway her isteğe bir **X-Correlation-Id** verir (gelen istekte varsa onu kullanır). Bu kimlik servislere HTTP başlığıyla, RabbitMQ mesajlarına da `correlationId` alanıyla taşınır.
- Loglar şu yoldan merkeze ulaşır:
  - **Grafana Alloy** Docker konteynerlerinin loglarını okur ([observability/alloy.alloy](observability/alloy.alloy));
  - **Loki** logları saklar;
  - **Grafana** logları gösterir.
- **http://localhost:3001** açılınca *Şarj İstasyonu – merkezi loglar* panosu gelir:
  - servis başına log sayısı;
  - **Korelasyon ID** kutusuna bir kimlik yapıştırınca o isteğin gateway, session, billing, telemetry ve simülatördeki bütün satırları **zaman sırasıyla**;
  - tüm servis logları.
- Korelasyon ID'yi arayüzde bir hata mesajının altında ya da tarayıcının ağ sekmesinde, cevabın `X-Correlation-Id` başlığında bulabilirsiniz.
- Yönetici girişi gerekirse: `admin` / `admin`.
- Tek bir servisin loglarına terminalden bakmak için: `docker compose logs -f session-service`

| Adres | Ne |
|---|---|
| http://localhost:3001 | Grafana (merkezi loglar) |

## Veri kaynakları

- **İstasyon konumları:** [Open Charge Map](https://openchargemap.org) (CC BY 4.0 / CC0), erişim 12.12.2026. Marmara Bölgesi'nin 11 ili, 530 istasyon.
- **Tarifeler:** 11 operatörün resmi web sitelerindeki fiyatlar ([services/station/seed/operator-tariffs.json](services/station/seed/operator-tariffs.json)). Resmi fiyatı bulunamayan operatörlerde AC/DC fiyatlarının medyanı kullanıldı; arayüzde **≈** ile işaretlidir.
- **Cüzdan sınırı:** aylık yükleme ve bakiye en fazla 5.500 TL (MASAK Genel Tebliği değişikliği, Resmî Gazete 23.09.2026, sayı 33379).
- **Navigasyon:**
  - [Google Maps URLs](https://developers.google.com/maps/documentation/urls/get-started)
  - [geo URI, RFC 5870](https://www.rfc-editor.org/rfc/rfc5870)
  - Harita: [OpenStreetMap](https://www.openstreetmap.org/copyright) (ODbL)

## Kapsam ve varsayımlar

- **Ödemeler simülasyondur.** Gerçek kart bilgisi alınmaz. Gerçek bir sistemde kart bilgisi PCI DSS kapsamında ödeme kuruluşunda kalır.
- **Demo hızlandırması:** simülatör enerjiyi `SIM_SPEED=30` katsayısıyla hızlandırır; böylece birkaç saniyede gerçekçi kWh değerleri oluşur.
- **Ön provizyon:** 68 kWh × soketin kWh fiyatı. Şarj, provizyonun %95'ine ulaşınca `OUT_OF_CREDIT` ile durur (%95 projenin varsayımıdır).
