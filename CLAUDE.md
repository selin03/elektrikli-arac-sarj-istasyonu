# Elektrikli Araç Şarj İstasyonu – SDYT Dönem Projesi

Bu dosya Claude Code için proje bağlamıdır. Kullanıcı (Selin) Türkçe yazar; cevapları Türkçe ver.
Proje tek kişilik. Son teslim: 13 Aralık 2026 23:59. Savunma: 17 Aralık 2026 13:00 (canlı demo, web arayüzünden).

## Konu
Simüle enerji tüketim olayları üretilir; yarıda kesilen şarj oturumu, o ana kadar verilen enerjiye göre faturalanır.

## Teknoloji
- Servisler: Node.js 20 + Express (TypeScript veya JavaScript)
- Arayüz: React (Vite)
- Mesaj kuyruğu: RabbitMQ
- Veritabanı: her servisin kendi PostgreSQL veritabanı
- Gateway: Express tabanlı API Gateway (JWT doğrulama, X-Correlation-Id ekleme)
- Loglama: JSON loglar + Loki + Grafana (merkezi), korelasyon ID her istekte ve her RabbitMQ mesajında
- Dağıtım: `docker compose up` ile tek komut
- Test: Postman koleksiyonu + Newman, GitHub Actions

## Servisler
1. auth-service: kullanıcılar, roller (DRIVER, OPERATOR), JWT üretimi
2. station-service: istasyon, soket, tarife; soket durumu AVAILABLE / RESERVED / CHARGING / FAULTED
3. session-service: şarj oturumu yaşam döngüsü, Saga orkestratörü
4. billing-service: cüzdan, ön provizyon, tahsilat, iade, fatura
5. telemetry-service: enerji ölçüm olaylarını saklar, oturum başına toplam kWh (sıra no ile idempotent)
6. charger-simulator: 5 sn'de bir `energy.meter` olayı; operatör isteğiyle `charging.interrupted`
7. calculate-invoice: serverless fonksiyon (durumsuz fatura hesabı), billing-service HTTP ile çağırır

## Ana akış ve Saga (RabbitMQ, orkestrasyon session-service'te)
1. Soket ayır (station) → başarısızsa oturum CANCELLED
2. Ön provizyon al (billing) → başarısızsa telafi: soketi serbest bırak
3. Şarjı başlat (simulator) → başarısızsa telafi: provizyonu iptal et, soketi serbest bırak
UI, geri alınan işlemi kullanıcıya göstermeli.

## Yarıda kesilen oturum
- Algılama: `charging.interrupted` olayı (POWER_OUTAGE, CABLE_UNPLUGGED, CONNECTOR_FAULT) veya 30 sn ölçüm gelmemesi (HEARTBEAT_TIMEOUT)
- Geç gelen ölçümler için kısa bekleme, sonra son geçerli ölçüme kadar enerji kesinleşir
- Kurallar: sadece verilen enerji ücretlendirilir; istasyon kaynaklı kesintide başlangıç ücreti alınmaz; sürücü kaynaklıda normal tarife; < 0.1 kWh ücretsiz
- Provizyondan fatura tutarı tahsil edilir, kalanı iade; tahsilat başarısızsa PAYMENT_FAILED + borç kaydı

## Oturum durumları
CREATED → CONNECTOR_RESERVED → AUTHORIZED → CHARGING → (STOPPING → COMPLETED) | INTERRUPTED → BILLING → BILLED
Yan dallar: CANCELLED (telafi), PAYMENT_FAILED

## Senkron / asenkron
- Senkron REST: UI → gateway → servisler, listeleme, billing → calculate-invoice
- Asenkron RabbitMQ: Saga adımları, enerji olayları, kesinti ve faturalama

## Zorunlu diğer maddeler
- Önce OpenAPI: her servis için `openapi.yaml`, kodlamadan önce yazılır
- Tutarlı REST: doğru HTTP metotları, durum kodları, tek tip hata formatı `{ error: { code, message, correlationId } }`
- Versiyonlama: `GET /api/v1/sessions/{id}` (kWh + tutar) ve `GET /api/v2/sessions/{id}` (maliyet kırılımı + ölçüm zaman çizelgesi)
- UI ekranları: giriş/kayıt, istasyon listesi, canlı şarj ekranı, geçmiş oturumlar/faturalar, operatör paneli (istasyon yönetimi, kesinti üret, tüm oturumlar). UI sadece gateway'e konuşur.
- Test vakaları (en az 5): başarılı şarj, geçersiz soket (400), tokensız (401), sürücü operatör ucunda (403), yetersiz bakiye telafisi, yarıda kesilen oturumun kısmi faturası
- README: kurulum ve çalıştırma adımları

## Çalışma kuralları
- Her adımı küçük tut, Selin'e ne yaptığını Türkçe açıkla; savunmada her satırı anlatabilmesi gerekiyor.
- Analiz, OpenAPI ve kod birbiriyle tutarlı kalmalı.

## Yol haritası
- 6 Ara: analiz, use case, durum diyagramı
- 7 Ara: OpenAPI tanımları, repo iskeleti, docker compose (Postgres, RabbitMQ, gateway)
- 8 Ara: auth, station, gateway JWT ve roller
- 9 Ara: session Saga, billing provizyon, telafi
- 10 Ara: simülatör, telemetry, kesinti algılama, serverless fatura
- 11 Ara: React arayüz
- 12 Ara: Postman, GitHub Actions, loglama, v1/v2
- 13 Ara: rapor, diyagramlar, README, kaynakça, e-posta
