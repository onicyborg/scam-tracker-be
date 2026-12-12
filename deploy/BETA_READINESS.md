# Operasi beta ScamTracker

## Paket rilis

Pilih digest web, API dan worker dari satu set yang lulus CI, migrasi, kontrak job dan smoke test. Set referensi lengkap `registry/image@sha256:…` pada `SCAMTRACKER_WEB_IMAGE`, `SCAMTRACKER_API_IMAGE`, dan `SCAMTRACKER_WORKER_IMAGE` untuk `compose.release.yaml`. API dan worker menerima jalur file environment privat terpisah. Gunakan Redis dan ClamAV yang dapat dijangkau melalui jaringan privat. Simpan set sebelumnya untuk rollback. Registry dan jaringan runtime harus privat sesuai SRS. Publikasikan port upstream web dan API ke loopback saja. Pisahkan port internal API (3002) dari ingress publik.

Gunakan `nginx.conf` sebagai konfigurasi kedua hostname dan salin `proxy-headers.conf` ke `/etc/nginx/scamtracker/`. Pasang sertifikat origin yang valid untuk kedua hostname dan gunakan Cloudflare Full (strict). Pada origin Cloudflare, batasi akses jaringan sesuai kebijakan ingress origin dan konfigurasikan pemulihan IP pengunjung hanya dari jaringan Cloudflare tepercaya. Nginx menimpa header IP yang diteruskan. Set `TRUSTED_PROXY_IPS` pada API ke alamat peer ingress aktual yang digunakan runtime. Jalankan `nginx -t` sebelum reload. Rujukan [IP pengunjung Cloudflare](https://developers.cloudflare.com/support/troubleshooting/restoring-visitor-ips/restoring-original-visitor-ips/).

Sediakan variabel publik Turnstile pada build image web lewat `NEXT_PUBLIC_TURNSTILE_SITE_KEY` dan secret verifikasi hanya pada runtime API lewat `TURNSTILE_SECRET_KEY`. Pakai widget yang hostname-nya mencakup domain web yang akan dirilis. Suntikkan secret Resend, GOWA, vault, PostgreSQL dan R2 dari penyimpanan privat. Konfirmasi penggunaan bucket privat dan scope token pada lingkungan tujuan.

Sebelum layanan menerima lalu lintas, buat snapshot dan jalankan migrasi sekali melalui koneksi direct dari artefak API menggunakan `node dist/src/migrate.js app` dan `node dist/src/migrate.js vault` dengan koneksi migrasi yang sesuai. Jalankan health readiness dari jaringan privat, lalu smoke web dan API melalui HTTPS. Verifikasi autentikasi dan cookie lewat hostname web, checker lewat kedua hostname, serta readiness melalui jaringan privat. Pastikan `/internal/` dan area staf melalui hostname API mengembalikan 404. Lakukan promosi Git sesuai AGENTS.md.

Jika readiness atau smoke gagal, hentikan promosi lalu lintas. Kembalikan web, API dan worker ke set digest sebelumnya selama kompatibel dengan skema dan job yang masih antre. Jika ada inkompatibilitas skema, gunakan prosedur pemulihan yang disetujui sebelum membuka layanan. Catat waktu mulai, dampak, versi dan hasil smoke.

Mount write hanya untuk direktori sementara dan cache Next.js sesuai compose. Ketiga aplikasi berjalan sebagai UID 1000 dengan semua capability Linux dilepas, `no-new-privileges` aktif, dan root filesystem read-only. Pertahankan database, Redis, ClamAV, serta port internal di jaringan privat. Tinjau hasil scan image dan risiko yang tersisa sebelum promosi.

## Pemeriksaan rutin

Scrape `/internal/metrics` dari jaringan internal. Contoh konfigurasi Prometheus dan unit test aturan ada di `qa/`. Verifikasi aturan dengan `promtool check rules alerts.yml` dan `promtool test rules alerts.test.yml` dari direktori tersebut. Tetapkan tujuan alert internal dan penanggung jawab sebelum peluncuran. Gunakan log Pino dan korelasikan request ID serta job ID untuk menelusuri kegagalan.

Untuk antrean yang menua, tinjau backlog, usia tertua dan kapasitas moderator. Jika kapasitas kurang, Super Admin dapat menurunkan batas kirim sementara dengan alasan dan waktu selesai. Cek satu draft, lookup, dan sanggahan sesudah perubahan. Ukur jumlah pengajuan, waktu review, permintaan bukti tambahan, sanggahan dan masalah pencocokan selama beta.

Untuk kegagalan scan, biarkan bukti tetap privat dan periksa worker, ClamAV, antrean serta penyimpanan. Untuk gangguan pencocokan atau paparan data, pertahankan audit, hentikan perubahan yang dapat memperbesar dampak, libatkan penanggung jawab insiden, dan verifikasi proyeksi sebelum membuka kembali. Simpan data privat di kanal incident yang dibatasi.

## Uji beban lokal

Buat basis data kosong `phase05_lookup`, jalankan migrasi, dan jalankan `pnpm build`. Jalankan `node deploy/qa/seed-and-serve-lookup.mjs` dengan `LOOKUP_QA_DATABASE_URL`, `LOOKUP_QA_REDIS_URL`, dan `LOOKUP_QA_FIXTURES` menunjuk ke konfigurasi serta file lokal yang bisa dibuang. Dari mesin yang sama, pakai `LOOKUP_QA_FIXTURES=<file>` saat menjalankan `k6 run deploy/qa/lookup.k6.js`. Dataset berisi 10.500 identifier sintetis yang mencakup bank, dompet dan QRIS. Laju uji lokal dilonggarkan untuk satu alamat loopback. Batas produksi diuji secara terpisah melalui suite checker.
