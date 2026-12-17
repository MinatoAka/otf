# Troubleshooting OTF

## Instalasi

| Masalah | Penyebab paling mungkin | Solusi |
|---|---|---|
| `otf` tidak muncul di `opencode plugin list` | Path salah, folder tidak berisi `package.json` + `src/index.ts`, atau config belum dimuat ulang | Periksa path di config / isi folder, lalu `/reload` atau restart OpenCode |
| Installer: `git tidak ditemukan` | Git belum terpasang | Pasang git (`apt install git`, `brew install git`, `pkg install git` di Termux), lalu ulangi |
| Installer: folder tujuan sudah ada | Ada instalasi lama non-git di lokasi yang sama | Hapus manual, jalankan dengan `--force`, atau set `OTF_DIR` ke lokasi lain |
| `curl` balas 404 | URL salah ketik atau tidak ada koneksi | Salin persis: `https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh` |
| Muncul dua baris/kompresi dobel | OTF terpasang lewat dua cara sekaligus | Pilih satu cara instalasi, hapus pendaftaran yang lain |
| Di Windows `curl \| sh` tidak jalan | Installer memakai shell POSIX | Pakai WSL2 untuk Cara 1, atau Cara 2 |

Kalau plugin gagal dimuat, lognya ada di
`~/.local/share/opencode/log/opencode.log` — cari baris `loading plugin`
dan nama `otf` di sekitar waktu error.

## Perilaku yang tampak seperti bug (padahal normal)

| Gejala | Penjelasan |
|---|---|
| Output `!cmd` manual tidak terkompresi | Jalur `session.shell` memang tidak melewati hook OTF. Uji lewat perintah ke model, mis. "jalankan `seq 1 300`" |
| Footer `otf • safe` tidak muncul walau kompresi jalan | Server service yang lama perlu restart setelah update supaya export `./tui` dibaca ulang |
| Output script gagal tidak terpotong walau panjang | Mode `safe` memang mempertahankan kegagalan sampai ambang `max(4 × maxLines, 500)` baris; pakai `"mode": "aggressive"` bila sengaja ingin dipotong di `maxLines` |
| Perintah yang sama menghasilkan penanda dedupe, bukan output penuh | Outputnya persis sama dengan panggilan sebelumnya dalam sesi yang sama dan masih ada di konteks. Cache dibersihkan saat compaction — setelah itu output penuh kembali |
| Output `grep`/`glob` tidak diringkas | Keduanya opt-in: tambahkan `"grep"`/`"glob"` ke opsi `tools` plugin di config |
| Angka hemat di footer terasa kurang pas | Footer memakai hitungan karakter (metadata juga menyertakan estimasi token kasar); tokenizer tiap model berbeda dan tidak tersedia di plugin |

## Batasan yang diketahui

- **OTF hanya berlaku untuk agent utama (penyebab utama komplain token).**
  Hook OTF hanya terdaftar di sesi agent utama, yaitu sesi tempat
  plugin dimuat. Sesi anak yang dibuat subagent tidak mewarisi hook
  `execute.after`, sehingga:
  - semua output tool di dalam subagent masuk konteksnya mentah
    (tanpa kompresi, tanpa dedupe sesi), dan
  - ringkasan/laporan akhir subagent yang ditulis ke sesi utama juga
    tidak melewati filter apa pun.
  Akibatnya pemakaian subagent bisa membocorkan token jauh lebih besar
  daripada penghematan OTF di sesi utama. Ini batas arsitektur
  OpenCode (pewarisan hook ke sesi anak adalah wewenang core), bukan
  bug plugin. Mitigasi yang tersedia dari sisi pengguna: kerjakan
  langsung di sesi utama untuk tugas yang sensitif token, batasi
  output yang diminta dari subagent (mis. "balas maksimal 20 baris"),
  atau terima biayanya secara sadar.
- Hanya jalur **tool** dari model yang dikompresi (`shell`/`bash`
  secara default; `grep`/`glob` bila di-opt-in). Jalur
  `session.shell` (mis. perintah `!cmd` manual di TUI dan background
  shell) memakai domain shell terpisah yang tidak punya hook
  `execute.after`, jadi outputnya tidak melewati OTF.
- Kompresi bersifat per-format perintah yang dikenal + generik.
  Command campuran diklasifikasikan per segmen (segmen non-generic
  pertama yang menang) — output antar-segmen tidak dipisahkan secara
  eksplisit, compressor khusus berikutnya berjalan di atas hasil
  gabungan dengan baris tak dikenal dipertahankan.
- Listing yang dikelompokkan mengasumsikan baris path tanpa spasi;
  output detail ala `ls -la` jatuh ke kompresi generik.
- Dedupe sesi hanya berlaku untuk output seukuran kandidat kompresi
  dan hanya dalam satu sesi — antar-sesi dan pasca-compaction cache
  mulai dari nol.
