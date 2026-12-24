# Operasi ScamTracker

Penyiapan VPS, secret, dan alur rilis ada di [VPS.md](VPS.md). Dokumen ini berisi pemeriksaan sebelum dan sesudah rilis.

## Paket rilis

API dan worker berjalan dari satu image backend; web memakai image frontend. `receive-release.sh` mencatat digest keduanya dan menjalankan `compose.release.yaml`. Redis dan ClamAV ikut dijalankan compose. Port web dan API hanya dibuka di loopback, dan port internal API (3002) tidak dipublikasikan.

Compose mengisi `TRUSTED_PROXY_IPS` untuk gateway Docker. IP pengunjung dipulihkan Nginx sesuai `VPS.md`. Jalankan `nginx -t` sebelum reload.

Ketiga aplikasi berjalan dengan semua capability Linux dilepas, `no-new-privileges` aktif, dan root filesystem read-only. Penulisan hanya ke `/tmp` dan cache Next.js.

## Migrasi

Migrasi dijalankan manual, satu kali, dari container yang memuat image baru:

1. Buat snapshot database dengan `pg_dump` ke `/opt/scamtracker-backups/`, lalu periksa isinya.
2. Jalankan `docker exec scamtracker-v3-api-1 node dist/src/migrate.js`. Perintah ini menerapkan migrasi `identity_vault` dan `public` sekaligus.
3. Pastikan `/api/v1/stats` membalas 200.

Jika kode baru membaca kolom yang ditambahkan migrasi, smoke test dapat gagal dan skrip mengembalikan image lama. Image lama tidak memuat berkas migrasi baru. Jalankan migrasi dari image baru sebelum rilis, atau selama container API baru masih menyala, lalu ulangi deployment yang gagal.

## Setelah rilis

`receive-release.sh` memeriksa kesiapan container, `/api/v1/stats`, dan memastikan `/internal/` membalas 404. Periksa juga login, cek tujuan, dan unggah bukti lewat hostname publik.

Jika smoke test gagal, skrip mengaktifkan set image terakhir yang tercatat di `release.env`. Jika skema sudah berubah secara inkompatibel, pulihkan skema dengan prosedur yang disetujui sebelum rollback image. Catat waktu mulai, dampak, versi, dan hasil smoke.

## Pemeriksaan rutin

`/internal/metrics` hanya tersedia di jaringan internal dan berisi `scamtracker_ready` serta `scamtracker_attachments_pending`. Jumlah lampiran tertunda yang terus naik berarti worker atau ClamAV bermasalah. Gunakan log Pino dan header `x-request-id` untuk menelusuri kegagalan.

Untuk kegagalan scan, biarkan bukti tetap privat dan periksa worker, ClamAV, serta penyimpanan. Untuk gangguan pencocokan atau paparan data, pertahankan audit, hentikan perubahan yang dapat memperbesar dampak, dan libatkan penanggung jawab insiden. Simpan data privat di kanal insiden yang dibatasi.
