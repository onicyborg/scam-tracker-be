# Rilis ScamTracker di VPS

Workflow di masing-masing repo memvalidasi PR dan push ke `main`. Push ke `development` memvalidasi, menerbitkan image repo ke GHCR, lalu mengirim digest ke VPS. Pemilik proyek membuat `development` dan mempromosikan revisi dari `main` di kedua repo.

## VPS

- Pasang `compose.release.yaml` dan `receive-release.sh` di `/opt/scamtracker` dengan kepemilikan root. Pasang konfigurasi Nginx dari repo pada port origin 8080: `nginx.conf` ke `sites-available/scamtracker`, lalu `proxy-headers.conf`, `security-headers.conf`, dan `real-ip.conf` ke `/etc/nginx/scamtracker/`. Proxy publik penyedia VPS mengakhiri TLS, meneruskan hostname asli, dan mengirim IP pengunjung di `X-Real-IP`. `nginx.conf` hanya mempercayai header itu dari alamat proxy (`set_real_ip_from`), sehingga rate limit dihitung per pengunjung. Jika alamat proxy berubah, perbarui baris tersebut. Jalankan `nginx -t` sebelum reload.
- Keraskan SSH: login hanya dengan kunci (`PasswordAuthentication no`, `PermitRootLogin prohibit-password`, `MaxAuthTries 3`), aktifkan `fail2ban` dengan jail `sshd`, dan `unattended-upgrades` untuk pembaruan keamanan.
- Pasang kunci SSH deployment khusus per repo dengan opsi `restrict,command="/opt/scamtracker/receive-release.sh api"` untuk backend dan argumen `web` untuk frontend.
- Pada environment GitHub `development` di kedua repo, set variabel `VPS_HOST`, `VPS_PORT`, dan secret `VPS_SSH_KEY` serta `VPS_KNOWN_HOSTS`.
- Tambahkan secret backend `VPS_ENV` berisi konfigurasi runtime PostgreSQL dan layanan terkait dalam format dotenv. Workflow mengirimnya lewat SSH. VPS menyimpan kandidat dengan mode 600 dan menggantikan env aktif setelah smoke test lulus. Frontend memakai `API_ORIGIN` yang ditetapkan Compose. Set `NODE_ENV=production`, `APP_ORIGIN=https://scamtracker.geats.web.id`, `REDIS_URL=redis://redis:6379` dan `CLAMAV_HOST=clamav`. Gunakan kredensial penyimpanan, email, WhatsApp, dan autentikasi dari konfigurasi privat deployment.
- Gunakan database `scamtracker` pada `scamtracker-postgres:5432` untuk `DATABASE_URL` dan `VAULT_DATABASE_URL`. Hostname ini adalah alias PostgreSQL pada jaringan Docker privat `scamtracker-db`, yang diakses API dan pemroses lampiran.
- Siapkan skema v3 sebelum promosi pertama. Semua koneksi memakai user pemilik database, jadi tidak ada langkah grant. Migrasi tidak berjalan otomatis saat rilis; lihat bagian Migrasi di `BETA_READINESS.md`. Untuk rilis yang mengubah kontrak API, siapkan versi yang kompatibel agar kedua repo bisa dipromosikan bertahap.

VPS menunggu kedua digest untuk rilis pertama. Worker pemindai dijalankan dari image backend yang sama. Skrip memeriksa readiness API, respons web, dan isolasi endpoint internal sebelum menyimpan referensi rilis. Jika pengujian gagal, skrip mengaktifkan kembali set image rilis terakhir yang tercatat. Jika skema berubah secara inkompatibel, pulihkan skema dengan prosedur yang sesuai sebelum mencoba rollback image.
