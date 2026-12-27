# Arusin Notes

Aplikasi catatan ringan buat Windows dan Linux/ArusinOS, bagian dari
ekosistem Arus (ArusinOS · Arus Browser · KursorAI · Arusin Notes).
Dibangun pakai Tauri v2 + Rust, frontend vanilla JS. Identitas Arus:
teal `#35c4b5` / `#0f766e` di atas gelap `#161a1e` / `#20242a`.

## Fitur

- Daftar catatan di sidebar, yang disematkan (pin) selalu di atas,
  sisanya urut terakhir diubah.
- Cari catatan dari isi teksnya (Ctrl+F), catatan baru Ctrl+N.
- Judul catatan otomatis dari baris pertama yang tidak kosong,
  kayak Apple Notes. Tidak ada kolom judul terpisah.
- Buat, edit, sematkan, hapus catatan. Hapus minta konfirmasi dulu.
- Tersimpan otomatis (autosave) ke file JSON lokal di folder data
  aplikasi (`notes.json`), ditulis atomik biar tidak rusak kalau
  aplikasi mati di tengah simpan. Tanpa internet pun semua jalan.
- Sinkron antar perangkat lewat server Arus Sync yang sama dengan
  bookmark Arus Browser (`https://arus-sync.alvinor803.workers.dev`,
  endpoint `/notes`):
  - **Masuk dengan Google**: browser sistem kebuka buat login, lalu
    aplikasi mengambil token sesi. Akun Google yang sama di
    perangkat mana pun = catatan yang sama.
  - Atau **token manual**: token yang sama di semua perangkat =
    catatan yang sama (minimal 16 karakter).
  - Auto-sinkron beberapa detik sesudah catatan berubah (kalau
    sudah masuk), sinkron sekali pas aplikasi dibuka, dan tombol
    **sinkron sekarang** buat manual.
  - Merge per catatan: versi `updated_at` paling baru yang menang.
    Hapus ikut menyebar (tombstone), jadi catatan yang dihapus di
    satu perangkat tidak hidup lagi gara-gara perangkat lain yang
    belum sinkron.

## Jujur soal keamanan sinkron

- Catatan yang tersinkron **disimpan apa adanya di server**
  (Cloudflare KV) dan **belum enkripsi ujung-ke-ujung (e2e)**.
  Artinya pengelola server secara teknis bisa membaca isinya.
  Jangan taruh kata sandi atau rahasia penting di catatan yang
  disinkronkan. Catatan lokal tanpa login tidak pernah keluar dari
  perangkat.
- Token sinkron tidak disimpan apa adanya di server: kunci datanya
  hash SHA-256 dari token / identitas akun Google.
- Login Google masih **mode tes (testing)**: cuma akun Google yang
  didaftarkan sebagai test user di Google Cloud Console yang bisa
  masuk. Akun lain akan ditolak Google sampai aplikasinya
  diverifikasi/dipublikasikan.
- Sesi login Google umurnya 90 hari; sesudah itu masuk lagi.
  Catatan lokal tidak hilang gara-gara sesi kedaluwarsa.
- Batas server: total catatan maks 2 MB per sinkron, maks 2000
  catatan, isi satu catatan maks 200 ribu karakter.

## Jalanin dari sumber

Butuh Rust + Node.js. Di Linux juga butuh dependensi sistem Tauri
(`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, dan kawan-kawan).

```sh
python3 scripts/make_icon.py   # bikin ikon (tidak ikut di-commit)
npm install
npm run tauri dev              # mode pengembangan
npm run tauri build            # build rilis
npm test                       # tes logika merge/judul/urutan
```

## Rilis

Build Windows (`.exe` portable + installer NSIS) dan Linux
(`.deb` + `.AppImage`) dibuat GitHub Actions tiap push ke `main`,
lalu diterbitkan sebagai release `v0.1.0-<nomor run>`. Windows
butuh WebView2 Runtime (biasanya sudah ada; installer mengunduhnya
kalau belum).

Lisensi MIT.
