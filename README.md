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

## Mode aman (default)

Prinsipnya: **baris error tidak pernah dibuang**. Yang dipadatkan hanya:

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
| shell lain (generik) | ANSI dibuang, `\r` progress dinormalkan, duplikat berurutan ≥3 jadi `×N`, baris kosong berlebih dirapikan, lalu bila > `maxLines` dipotong head+tail dengan penanda — baris error di bagian tengah diselamatkan. |

Aturan jaring pengaman:

- Output kecil (< `minLines` dan < `minBytes`) tidak diubah sama sekali
  (selain strip ANSI).
- Hasil kompresi tidak pernah lebih panjang dari aslinya; kalau tidak hemat,
  output asli yang dipakai.
- Kegagalan (`exit code` ≠ 0 atau status error) pada command generik tidak
  dipotong di ambang normal — baru dipotong bila sangat panjang, itupun baris
  error beserta konteksnya diselamatkan.
- Footer statistik `[otf] hemat 68% (8234→2611 char, go-test)` hanya ditambah
  bila hematnya nyata (>150 char).

## Instalasi

### Cepat (rekomendasi)

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh
```

Installer men-clone repo ini ke direktori plugin global
(`~/.config/opencode/plugins/otf`, atau `$XDG_CONFIG_HOME/opencode/plugins/otf`),
yang otomatis ditemukan OpenCode saat startup — tidak perlu edit config.
Sesudahnya buka OpenCode (atau `/reload`) dan verifikasi dengan
`opencode plugin list` (harus ada baris `otf`).

Variabel yang bisa diatur: `OTF_DIR` (tujuan), `OTF_REF` (branch/tag, default
`main`), `OTF_REPO_URL`. Update: jalankan lagi perintah yang sama.
Hapus instalasi:

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh -s -- --uninstall
```

### Manual via config

Daftarkan sebagai plugin lokal di `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/ke/otf",
      "options": {
        "mode": "safe"
      }
    }
  ]
}
```

Plugin ini juga bisa dimuat lewat mekanisme shortcut: letakkan direktori ini
di `~/.config/opencode/plugins/` (global) atau `.opencode/plugins/` (per
proyek), maka OpenCode menemukannya lewat `package.json` + `exports`.

Mematikan plugin dari config yang lebih spesifik:

```jsonc
{ "plugins": ["-otf"] }
```

## Opsi

Semua opsi opsional; default ditunjukkan di bawah.

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar hook sama sekali. |
| `mode` | `"safe"` | `"aggressive"` = pemotongan generik juga berlaku pada output gagal di ambang normal (baris error tetap diselamatkan). |
| `stripAnsi` | `true` | Buang escape sequence ANSI dari output. |
| `stats` | `true` | Tambahkan footer `[otf] hemat ...%`. |
| `minLines` | `25` | Output dengan baris kurang dari ini (dan byte kurang dari `minBytes`) diteruskan apa adanya. |
| `minBytes` | `1200` | Lihat `minLines`. |
| `maxLines` | `120` | Batas baris hasil kompresi generik. |
| `headLines` | `60` | Baris awal yang dipertahankan saat pemotongan head+tail. |
| `tailLines` | `40` | Baris akhir yang dipertahankan. |
| `tools` | `["shell", "bash"]` | Nama tool yang diproses. |

## Batasan yang diketahui

- Hanya jalur **tool** `shell`/`bash` dari model yang dikompresi. Jalur
  `session.shell` (mis. perintah `!cmd` manual di TUI dan background shell)
  memakai domain shell terpisah yang tidak punya hook
  `execute.after`, jadi outputnya tidak melewati OTF.
- Kompresi bersifat per-format perintah yang dikenal + generik. Command
  campuran (`cmd1 && cmd2`, pipeline) diklasifikasikan dari pola yang
  ditemukan di string command.
- Estimasi hemat memakai jumlah karakter, bukan tokenizer — cukup akurat
  untuk semua bahasa latin/ASCII, sedikit meleset untuk emoji/CJK.

## Pengembangan

```bash
npm install
npm test          # 28 test: filter murni + wiring hook plugin (mock ctx V2/V1)
npm run typecheck # tsc --noEmit
```

Tes integrasi lewat server asli: jalankan OpenCode dengan plugin ini
terdaftar, lalu minta model menjalankan `seq 1 300` atau `go test -v ./...`
— output pada pesan tool berikutnya akan terpotong dengan penanda `[otf]`.

Hasil pengujian dan demo (sebelum/sesudah + angka hemat dari sesi live)
terdokumentasi di **[docs/hasil-test.md](docs/hasil-test.md)**.
