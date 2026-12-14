# OTF — OpenCode Token Filter

[![CI](https://github.com/MinatoAka/otf/actions/workflows/ci.yml/badge.svg)](https://github.com/MinatoAka/otf/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/otf)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?label=version&prefix=v&query=%24.version&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fotf%2Fmain%2Fpackage.json)](package.json)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-plugin%20server-blueviolet)](https://opencode.ai/docs/build/plugins)
[![Node.js](https://img.shields.io/badge/dynamic/json?label=node&color=brightgreen&query=%24.engines.node&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fotf%2Fmain%2Fpackage.json)](package.json)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-lightgrey)
[![Support via Saweria](https://img.shields.io/badge/Support-Saweria-orange)](https://saweria.co/AKaAturDompet)

Plugin server OpenCode (V2, dengan shim V1) yang memangkas output tool `shell`
sebelum masuk ke konteks LLM. Setiap format output diperlakukan sesuai
strukturnya — ringkasan test, status git, progress build, sampai pemotongan
generik — dan semuanya native TypeScript: tidak ada binary eksternal, tidak
ada command yang di-rewrite. Output dikompresi *setelah* eksekusi, tepat di hook
`tool.execute.after`.

## Cara kerja

1. `execute.before` mencatat command shell per call ID.
2. Command dieksekusi normal di shell.
3. `execute.after` mengompresi teks hasil (`output`/`content`) lalu mengganti
   result tool-nya, sekaligus menyisipkan metadata `otf` (alasan, ukuran
   sebelum/sesudah, persen hemat). Metadata asli tool tidak disentuh.
4. Bila kompresi gagal karena sebab apa pun, output asli diteruskan — plugin
   tidak pernah menggagalkan tool call.

## Penanda di TUI

Biar kelihatan pluginnya jalan (bukan cuma catatan di dalam output tool),
OTF memasang penanda persisten di antarmuka OpenCode:

- **Footer prompt & layar awal:** `otf • safe` selama plugin aktif (mengikuti
  mode yang diset — `otf • aggressive` bila mode agresif). Sengaja sesingkat
  itu, cukup sebagai penanda aktif. Bila `enabled=false`, tertulis `otf • off`.
  Angka hemat per output tetap ada di footer output itu sendiri
  (`[otf] hemat ...%`), dan total hemat sesi ada di perintah `/otf`.
- **Toast saat TUI dimuat:** "OTF aktif — output shell yang terlalu panjang
  akan dikompresi sebelum masuk konteks".
- **Perintah `/otf`:** menampilkan statistik sesi lewat toast (jumlah output
  dikompresi, total char sebelum→sesudah, alasan terakhir) — bisa juga dari
  command palette dengan judul "OTF: tampilkan statistik kompresi".

Statistik ini mengalir dari server part ke TUI part lewat RPC internal
plugin, jadi footer selalu mengikuti keadaan terkini tanpa perlu refresh.

> Catatan: setelah memasang/mengupdate OTF, **restart OpenCode** (atau
> `/reload`) supaya server membaca ulang `package.json` dan menemukan bagian
> TUI-nya. Tanpa restart, footer bisa belum muncul walaupun kompresinya
> sendiri sudah jalan.

## Mode safe vs aggressive

OTF punya dua mode, diatur lewat opsi `mode` (default `"safe"`; nilai lain
selain `"aggressive"` selalu dianggap `"safe"`):

```jsonc
"options": { "mode": "aggressive" }   // atau "safe"
```

**Kedua mode tidak mengubah prompt, input tool, atau command yang dijalankan.**
Command dieksekusi persis seperti aslinya; kompresi hanya terjadi *setelah*
eksekusi, pada teks hasil tool yang dibaca model. Perbedaannya hanya soal
seberapa jauh **output gagal** boleh dipotong.

### Yang sama di kedua mode

- **Format khusus selalu diringkas dengan cara yang sama**, sukses maupun
  gagal — mode tidak mengubah cara format-format ini bekerja:

  | Kategori | Yang diringkas |
  |---|---|
  | `go test` | Hasil per paket/test yang lulus → satu baris ringkasan (`✓ go test lulus — 12 paket ok, 84 test pass, total 3.21s`). Kegagalan dan detailnya utuh. |
  | `cargo test` | Baris `test ... ok` → hitungan; bagian `failures:` dan `test result:` dipertahankan. |
  | `npm test` / jest / vitest / mocha / `bun test` | Baris `✓`/`PASS` per test → hitungan; ringkasan `Test Suites:`/`Tests:` dipertahankan. |
  | `pytest` | Progress titik-titik dan baris `PASSED` → hitungan; bagian `FAILED`/`ERROR` utuh. |
  | `git status` | Format panjang → ringkasan per kategori (staged/unstaged/untracked) per branch; semua baris hint `(use ...)` dibuang. |
  | `git log` | `--oneline` dipotong di 30 commit; format biasa → hash + subjek saja. |
  | `git diff` | Baris konteks tak berubah di luar 2 baris sekitar perubahan disembunyikan per hunk. |
  | build (`cargo build`, `go build`, `npm run build`, `tsc`, `make`) | Baris progress (`Compiling ...`, spinner, dsb.) yang massal dibuang; warning/error utuh. |
  | `go vet` | Diagnostik dikelompokkan dengan header jumlah per file; baris yang persis sama didedupe (`×N`). |
  | traceback Python | Frame diringkas: hanya 3 frame terakhir + baris exception dipertahankan. |
  | listing (`find`, `tree`, `ls`) | Path panjang dikelompokkan per direktori (jumlah + contoh nama). |
  | JSON (output generik) | Dokumen JSON valid di-minify whitespace-nya secara lossless sebelum pemotongan generik. |

- **Pembersihan generik selalu berlaku** untuk output kandidat (≥ `minLines`
  baris **atau** ≥ `minBytes` byte): ANSI dibuang, `\r` progress dinormalkan,
  baris kosong berlebih dirapikan, duplikat berurutan ≥3 dijadikan `×N`, warning yang sama persis walau tidak berurutan juga di-`×N`-kan, dan
  baris sangat panjang (>4.000 char) dipotong jadi 2.000 char awal + 500 char
  akhir dengan penanda. Baris noise (spinner, `Downloading ...`, `Get:`/`Hit:`
  ala apt) hanya dibuang pada output **sukses** — pada output gagal baris
  noise dipertahankan, supaya konteks kegagalannya tidak berubah.
- **Output kecil tidak dipotong**: bila bukan format khusus dan berada di
  bawah `minLines` **dan** `minBytes`, output diteruskan apa adanya selain
  strip ANSI/`\r`.
- **Jaring pengaman**: hasil kompresi tidak pernah lebih panjang dari
  aslinya; kalau tidak hemat, output asli yang dipakai. Footer
  `[otf] hemat 68% (8234→2611 char, go-test)` hanya ditambah bila hematnya
  nyata (>150 char).
- Output dianggap **gagal** bila status tool error, ada baris
  `exit code` ≠ 0, atau (untuk command non-test) ada baris yang cocok dengan
  pola error (`FAIL`, `panic:`, `error:`, `Traceback`, `AssertionError`,
  `BUILD FAILED`, `fatal:`, `✗`, dst.).

### Bedanya: pemotongan output gagal

| Situasi | `"safe"` (default) | `"aggressive"` |
|---|---|---|
| Command generik **sukses** > `maxLines` | Dipotong head+tail (sama) | Dipotong head+tail (sama) |
| Command generik **gagal**, panjangnya ≤ ambang | Tidak dipotong — hanya dibersihkan; ambangnya `max(4 × maxLines, 500)` baris | Dipotong bila > `maxLines` baris (ambang normal) |
| Command generik **gagal**, sangat panjang | Dipotong head+tail seperti aggressive | Dipotong head+tail |
| Format khusus **gagal**, hasil ringkasannya masih > `maxLines` | **Tidak** dipotong lagi — ringkasan dibiarkan utuh | Diteruskan ke pemotongan generik head+tail |
| Format khusus sukses, masih > `maxLines` | Dipotong generik (sama) | Dipotong generik (sama) |

Pemotongan selalu berbentuk **head+tail**: `headLines` baris awal dan
`tailLines` baris akhir dipertahankan, tengahnya diganti penanda
`… [otf] N baris dihilangkan dari total M baris …`.

**Baris error di bagian tengah diselamatkan di kedua mode.** Saat
pemotongan terjadi, baris-baris yang cocok dengan pola error di bagian
tengah ikut disalin ke bawah penanda (kuota penyelamatan ±60 baris,
termasuk konteks ±2 baris di sekitarnya untuk output gagal). Jadi mode
aggressive tidak membuang baris error begitu saja — risikonya adalah konteks
*non-error* di tengah (mis. urutan langkah sebelum gagal) yang hilang lebih
awal, dan di output yang luar biasa panjang baris error di tengah yang
jumlahnya jauh melampaui kuota penyelamatan bisa terlewat.

### Contoh angka (dengan default `maxLines=120`, `headLines=60`, `tailLines=40`)

- **`seq 1 300` (sukses, 300 baris):** kedua mode sama — 60 baris awal +
  penanda 200 baris dihilangkan + 40 baris akhir.
- **Script gagal 300 baris (exit code 1):** `safe` meneruskan ±300 baris
  (hanya dibersihkan) karena ambangnya 500 baris; `aggressive` memotongnya
  jadi 60 + penanda (+ baris error yang diselamatkan) + 40.
- **Script gagal 600 baris:** kedua mode memotong — `safe` pun sudah melewati
  ambang 500 barisnya.
- **`go test` gagal dengan stack trace panjang:** ringkasan khususnya sama
  di kedua mode. Bila ringkasannya masih >120 baris, `safe` membiarkannya
  utuh, `aggressive` memotongnya lagi secara generik.
- **Build gagal dengan ribuan baris `Compiling ...`:** baris progress-nya
  dibuang oleh kompresi khusus build di **kedua** mode; mode hanya berpengaruh
  bila sisa outputnya masih > `maxLines`.

### Memilih mode

- **`safe`** — rekomendasi umum, terutama saat debugging: konteks kegagalan
  dipertahankan sejauh mungkin, hemat tetap besar karena baris sukses/progress
  yang berulanglah yang diringkas.
- **`aggressive`** — cocok untuk log CI/build yang panjang dan berulang,
  output gagal yang rutin, atau saat budget token ketat. Kamu menerima risiko
  konteks tengah hilang lebih cepat (baris error tetap diselamatkan dalam
  kuota di atas).
- Mode berinteraksi dengan opsi lain: ambang `safe` dihitung dari `maxLines`
  (`max(4 × maxLines, 500)`, jadi menaikkan `maxLines` ke 200 membuat ambang
  gagalnya 800 baris), dan `headLines`/`tailLines` menentukan berapa banyak
  awal/akhir yang dipertahankan saat pemotongan terjadi di mode mana pun.

## Instalasi

OTF adalah plugin server OpenCode. Ada **tiga cara** memasang — pilih **satu**
saja. Jangan dicampur: plugin yang sama terdaftar dua kali membuat hook-nya
berjalan dobel.

### Prasyarat

- OpenCode sudah terpasang dan bisa dijalankan (`opencode --version`)
- `git` terpasang (untuk Cara 1 & 2)
- Koneksi internet saat instalasi pertama

Tidak perlu Node/npm untuk pemakaian normal — plugin berjalan di runtime
OpenCode dan modul `@opencode/plugin`-nya disediakan OpenCode. Node ≥22
hanya dibutuhkan kalau kamu mau menjalankan test/typecheck dari source code.

### Cara 1 — Installer satu perintah (disarankan)

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh
```

Yang dilakukan installer:

1. Men-clone repo ini (branch `main`) ke
   `~/.config/opencode/plugins/otf` — mengikuti `$XDG_CONFIG_HOME` bila diset.
2. Folder itu otomatis ditemukan OpenCode setiap startup, jadi **tidak perlu
   edit config sama sekali**.
3. Tidak menjalankan `npm install` apa pun.

Didukung di Linux, macOS, dan Termux. Di Windows pakai WSL2 untuk cara ini,
atau langsung ke Cara 2.

### Cara 2 — Clone manual + daftarkan di config

```bash
git clone https://github.com/MinatoAka/otf.git ~/otf
```

Lalu buka config global OpenCode
(`~/.config/opencode/opencode.json(c)`; di Windows:
`%USERPROFILE%\.config\opencode\opencode.jsonc`) dan tambahkan:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/kamu/otf",
      "options": { "mode": "safe" }
    }
  ]
}
```

Ganti `/home/kamu/otf` dengan path absolut folder hasil clone — JSON tidak
mengenal `~`. Kalau key `plugins` sudah ada, tambahkan entri baru ke array
yang sama, jangan menimpanya.

Perubahan config diterapkan live, tetapi plugin baru dimuat setelah
`/reload` di TUI atau membuka sesi `opencode` baru.

### Cara 3 — Taruh di direktori plugins (tanpa installer, tanpa config)

Hasil akhirnya sama dengan Cara 1, dikerjakan manual:

```bash
git clone https://github.com/MinatoAka/otf.git ~/.config/opencode/plugins/otf
```

Direktori `~/.config/opencode/plugins/<nama>/` yang berisi `package.json`
beserta `exports`-nya otomatis ditemukan OpenCode. Jangan sekalian
mendaftarkan path yang sama lewat Cara 2.

### Verifikasi instalasi

```bash
opencode plugin list
```

Harus muncul baris seperti ini (kolom SOURCE menyesuaikan lokasimu):

```text
ID   VERSION  SOURCE
otf  local    /home/kamu/.config/opencode/plugins/otf
```

Tanda paling cepat dari dalam TUI: footer prompt menampilkan penanda
`otf • safe` (lihat [Penanda di TUI](#penanda-di-tui)). Lalu di sesi
OpenCode, minta model menjalankan `seq 1 300`. Output yang sampai ke model
akan terpotong head+tail dan diakhiri penanda `[otf] hemat ...%` — itu tanda
OTF bekerja.

Catatan: OTF hanya memproses output tool `shell` dari model. Perintah manual
`!seq 1 300` yang diketik sendiri di TUI **tidak** kena kompresi (jalur itu
memakai domain shell terpisah) — itu perilaku normal, bukan tanda gagal pasang.

### Update

- Cara 1: jalankan lagi perintah `curl ... | sh` — installer akan
  fast-forward pull ke versi terbaru.
- Cara 2 & 3: `git -C <folder-otf> pull --ff-only`, lalu `/reload` atau
  buka sesi baru.

### Uninstall / mematikan sementara

- **Cara 1:** `curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh -s -- --uninstall`
  (menghapus folder instalasi; lalu `/reload` atau restart OpenCode)
- **Cara 2:** hapus entri `otf` dari array `plugins` di config — folder
  clone boleh dibiarkan atau dihapus manual.
- **Cara 3:** hapus folder `otf` dari direktori plugins.
- **Semua cara, tanpa uninstall:** tambahkan `"-otf"` ke array `plugins`
  di config yang lebih spesifik (mis. config proyek) untuk menonaktifkan OTF
  di sana saja.

### Troubleshooting

| Masalah | Penyebab paling mungkin | Solusi |
|---|---|---|
| `otf` tidak muncul di `opencode plugin list` | Path salah, folder tidak berisi `package.json` + `src/index.ts`, atau config belum dimuat ulang | Periksa path di config / isi folder, lalu `/reload` atau restart OpenCode |
| Installer: `git tidak ditemukan` | Git belum terpasang | Pasang git (`apt install git`, `brew install git`, `pkg install git` di Termux), lalu ulangi |
| Installer: folder tujuan sudah ada | Ada instalasi lama non-git di lokasi yang sama | Hapus manual, jalankan dengan `--force`, atau set `OTF_DIR` ke lokasi lain |
| `curl` balas 404 | URL salah ketik atau tidak ada koneksi | Salin persis: `https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh` |
| Output `!cmd` manual tidak terkompresi | Jalur `session.shell` memang tidak melewati hook OTF | Normal. Uji lewat perintah ke model, mis. "jalankan `seq 1 300`" |
| Muncul dua baris/kompresi dobel | OTF terpasang lewat dua cara sekaligus | Pilih satu cara instalasi, hapus pendaftaran yang lain |
| Di Windows `curl \| sh` tidak jalan | Installer memakai shell POSIX | Pakai WSL2 untuk Cara 1, atau Cara 2 |

Kalau plugin gagal dimuat, lognya ada di
`~/.local/share/opencode/log/opencode.log` — cari baris `loading plugin`
dan nama `otf` di sekitar waktu error. Variabel installer yang tersedia:
`OTF_DIR` (tujuan), `OTF_REF` (branch/tag, default `main`), `OTF_REPO_URL`.

## Opsi

Semua opsi opsional; default ditunjukkan di bawah.

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar hook sama sekali. |
| `mode` | `"safe"` | `"aggressive"` = output gagal dipotong di ambang normal `maxLines` (baris error tetap diselamatkan). Detail: [Mode safe vs aggressive](#mode-safe-vs-aggressive). |
| `stripAnsi` | `true` | Buang escape sequence ANSI dari output. |
| `stats` | `true` | Tambahkan footer `[otf] hemat ...%`. |
| `minLines` | `25` | Output dengan baris kurang dari ini (dan byte kurang dari `minBytes`) diteruskan apa adanya. |
| `minBytes` | `1200` | Lihat `minLines`. |
| `maxLines` | `120` | Batas baris hasil kompresi generik. |
| `headLines` | `60` | Baris awal yang dipertahankan saat pemotongan head+tail. |
| `tailLines` | `40` | Baris akhir yang dipertahankan. |
| `tools` | `["shell", "bash"]` | Nama tool yang diproses. Tambahkan `"grep"`/`"glob"` untuk ikut meringkas output kedua tool itu per file/direktori (opt-in; `read` sengaja tidak ada di daftar ini karena outputnya dipakai untuk menyusun edit). |

## Batasan yang diketahui

- Hanya jalur **tool** `shell`/`bash` dari model yang dikompresi. Jalur
  `session.shell` (mis. perintah `!cmd` manual di TUI dan background shell)
  memakai domain shell terpisah yang tidak punya hook
  `execute.after`, jadi outputnya tidak melewati OTF.
- Kompresi bersifat per-format perintah yang dikenal + generik. Command
  campuran (`cmd1 && cmd2`, pipeline) diklasifikasikan per segmen:
  jenis diambil dari segmen non-generic pertama dari kiri.
- Estimasi hemat memakai jumlah karakter, bukan tokenizer — cukup akurat
  untuk semua bahasa latin/ASCII, sedikit meleset untuk emoji/CJK.
  Metadata result juga menyertakan estimasi token kasar
  (`beforeTokens`/`afterTokens`, ~4 char/token + 1 per karakter CJK).
- Output yang *persis sama* yang muncul lagi dalam satu sesi diganti
  penanda dedupe singkat (cache sidik output, maks. 50 entri) — cache
  ini dibersihkan saat compaction sesi, karena output lama mungkin
  sudah tidak ada di konteks. Logika ini hanya berlaku untuk output
  seukuran kandidat kompresi.

## Pengembangan

```bash
npm install
npm test          # 41 test: filter murni + wiring hook plugin (mock ctx V2/V1)
npm run typecheck # tsc --noEmit
```

Tes integrasi lewat server asli: jalankan OpenCode dengan plugin ini
terdaftar, lalu minta model menjalankan `seq 1 300` atau `go test -v ./...`
— output pada pesan tool berikutnya akan terpotong dengan penanda `[otf]`.

Hasil pengujian dan demo (sebelum/sesudah + angka hemat dari sesi live)
terdokumentasi di **[docs/hasil-test.md](docs/hasil-test.md)**.
