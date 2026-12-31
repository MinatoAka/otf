# OTF — OpenCode Token Filter

[![CI](https://github.com/MinatoAka/otf/actions/workflows/ci.yml/badge.svg)](https://github.com/MinatoAka/otf/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/MinatoAka/otf)](LICENSE)
[![Version](https://img.shields.io/badge/dynamic/json?label=version&prefix=v&query=%24.version&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fotf%2Fmain%2Fpackage.json)](package.json)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-plugin%20server-blueviolet)](https://opencode.ai/docs/build/plugins)
[![Node.js](https://img.shields.io/badge/dynamic/json?label=node&color=brightgreen&query=%24.engines.node&url=https%3A%2F%2Fraw.githubusercontent.com%2FMinatoAka%2Fotf%2Fmain%2Fpackage.json)](package.json)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Termux-lightgrey)
[![Support via Saweria](https://img.shields.io/badge/Support-Saweria-orange)](https://saweria.co/AKaAturDompet)

> **English summary:** OTF (OpenCode Token Filter) compresses verbose tool
> output (shell, tests, git, builds, CI, grep/glob, and soft-path plugin/web
> tools) before it enters the LLM context — structure-aware per format,
> errors preserved, commands never rewritten, fail-open. Full documentation
> below is in Bahasa Indonesia.

Plugin server OpenCode (V2, dengan shim V1) yang memangkas output tool
`shell` sebelum masuk ke konteks LLM — tepat di hook `tool.execute.after`,
setelah eksekusi, tanpa men-rewrite command apa pun. Setiap format
diperlakukan sesuai strukturnya, selalu native TypeScript: tidak ada
binary eksternal, dan bila kompresi gagal output asli diteruskan
(fail-open).

## Fitur

| Kategori | Yang diringkas |
|---|---|
| Test (`go test`, `cargo test/bench`, jest/vitest/mocha, `pytest`) | Baris lulus per test/paket/benchmark → satu baris ringkasan; kegagalan dan detailnya utuh. |
| Rust (`rustc`, `rustfmt`, diagnostik Cargo) | Diagnostic `error`/`warning`, lokasi file:baris, source snippet, help/note, dan diff rustfmt dipertahankan; progres compiler massal diringkas. |
| Git (`status`, `log`, `diff`, `--stat`) | Status jadi ringkasan per kategori, log dipotong per commit, konteks diff tak berubah disembunyikan per hunk, daftar file `--stat` diringkas dengan hitungan + baris ringkasan. |
| Build (`cargo/go/npm/make/tsc`) + `go vet` | Baris progress massal dibuang (warning/error utuh); diagnostik vet dikelompokkan per file dan didedupe. |
| GitHub Actions (command mengandung `github-actions`) | Baris progres CI massal (Downloading/Installing/Fetching/…) dibuang; annotation `::error`/`::warning`/`::fatal` dan baris hasil dipertahankan utuh. |
| Traceback Python, listing, JSON | Traceback → 3 frame terakhir + exception; listing panjang → grup per direktori; JSON valid → minify lossless, JSON besar yang tak hemat → deskripsi bentuk (kolom+tipe, jumlah baris/bentuk, 2 sampel) bukan head+tail. |
| Jalur historis | Tool-result lama di riwayat yang belum terkompresi ditekan lagi lewat hook `context` tepat sebelum request (idempotent, hasil terakhir tidak disentuh). |
| Generik (output lain yang panjang) | ANSI/CR dibersihkan, duplikat berurutan, warning yang sama persis, dan baris log identik yang tersebar (≥5×, baris kurung tidak disentuh) di-`×N`-kan, baris raksasa dipotong, lalu head+tail dengan penyelamatan baris error di mode mana pun. |
| Dedupe sesi | Output yang persis sama pada panggilan berikutnya dalam sesi yang sama diganti penanda sidik pendek (cache dibersihkan saat compaction) — kecuali tool `execute` (Code Mode), yang hasil query-nya tidak pernah disembunyikan di balik penanda. |
| Output penuh lokal | Versi utuh tiap kompresi tersimpan per sesi di belakang pointer `[otf-ref:<id>]`; ambil jendela barisnya dengan `otf_fetch`, daftar dengan `otf_resume`, atau cari keyword (case-insensitive, terbatas 100 file/8 MB/20 match) dengan `otf_search` — tidak pernah didorong otomatis ke konteks. |
| Nudge disiplin tool | Pola shell yang punya padanan tool khusus ditandai satu baris `△ disiplin:` pada outputnya sendiri (termasuk saat output tidak terkompresi): baca file via `cat`/`head`/`tail`/`sed`-print → diarahkan ke tool `read`; suite penuh lokal (`go test ./...`, `npm test`, `pytest`/`cargo test` polos) → diarahkan ke `builder_test_cmd`/CI (suite yang dialihkan ke file `.log` tidak ditandai); rantai `cd`/`&&`/`;` → satu perintah per panggilan + `workdir`; `gh run/release` mentah → tool deployer (parameter `directory` untuk repo lain dari root sesi); `tmux capture-pane/send-keys` mentah → `builder_tui_*`; `grep -r` → tool `grep`/`glob`. Command identik yang diulang untuk ketiga kalinya dalam satu sesi dan workdir yang sama juga dinudge sekali (penjaga loop, bounded). Advisory saja — tidak pernah memblokir atau mengubah command; bentuk terarah dan pengecualian sah (`tail -f`, heredoc, `sed -i`) tidak ditandai. |
| Statistik per sesi | Angka footer dan perintah `/otf` dihitung per `sessionID` (tanpa parameter: sesi terakhir yang aktif) dan dipersistensikan ke storage plugin; counter auto-reset tiap 24 jam dan bucket sesi lama di-prune otomatis (maks. 100 sesi / umur 30 hari) sehingga total tidak menumpuk selamanya. Breakdown per-tool (jumlah, char sebelum/sesudah; maks 32 tool per sesi) tersedia di field `byTool` RPC stats dan hasil `otf_resume`. |
| Laporan token tercatat (di `otf_resume`) | Hasil `otf_resume` menyertakan field `usage`: token/cost **tercatat** per sesi dari `opencode.db` read-only (agregat server `session_v2`, rincian per model, rasio cache-hit) — terpisah tegas dari estimasi hemat karakter, tanpa tool/skema baru. Db/python3 tidak tersedia → field `usageError` (fail-open); resume tetap berhasil. Metadata kompresi melabeli token-nya terus terang (`tokenSource: "estimated"`); hasil yang mendekati budget baris ditandai `△ mendekati batas output` + field `budgetNearLimit`. |
| `grep`/`glob` (opt-in) | Hasil grep dikelompokkan per file dan hasil glob per direktori, bila kedua tool itu ditambahkan ke opsi `tools`. Tool `read` sengaja tidak pernah dikompresi. |
| Tool plugin lain (opt-in wildcard) | Nama tool mendukung pola awalan (`builder_*`, `reviewer_*`, `deployer_*`, `memory_*`, `writer_*`) dan `webfetch`/`websearch`. Tool-tool ini masuk jalur **soft**: hanya minify JSON lossless, dedupe, dan pembersihan — isi tengah tidak dipotong head+tail oleh OTF (output yang masih melewati batas `tool_output` tetap dipotong core dari tengah sejak v2.6.4, dengan penanda + file tersimpan). `read`/`edit`/`write`/`question`/`skill` terblokir keras dan tidak pernah dikompresi apa pun isinya daftar `tools`. |

> **Keterbatasan di luar kendali OTF: OTF hanya berlaku untuk agent utama.**
> Hook OTF hanya berjalan di sesi tempat plugin dimuat (sesi utama /
> agent utama).
> Sesi anak yang dibuat subagent (mis. `general`/`explore`/subagent
> khusus) **tidak mewarisi** hook `execute.after` OTF, jadi output tool
> di dalam subagent masuk konteks **mentah tanpa kompresi**, dan laporan
> akhirnya kembali ke sesi utama juga tanpa penyaringan. Inilah penyebab
> utama kebocoran token saat subagent dipakai intensif — dan ini bukan
> bug yang bisa diperbaiki dari sisi plugin: pewarisan hook ke sesi anak
> adalah wewenang core OpenCode. Rekomendasi: untuk pekerjaan yang
> sensitif token, kerjakan langsung di sesi utama (semua output terfilter
> OTF), atau terima biaya konteks subagent apa adanya. Detail teknisnya
> di [docs/troubleshooting.md](docs/troubleshooting.md) dan
> [docs/arsitektur.md](docs/arsitektur.md).

Mode default **`safe`** mempertahankan konteks kegagalan sejauh mungkin
hanya baris sukses/progress yang dipadatkan; `"aggressive"` memotong
output gagal di ambang normal. Keduanya tidak pernah membuang baris
error begitu saja — detail dan contoh angkanya ada di
[docs/panduan-penggunaan.md](docs/panduan-penggunaan.md).

## Struktur

```
otf/
├── .github/workflows/ci.yml   CI: test + typecheck
├── docs/                      Dokumentasi lengkap (lihat bawah)
├── src/
│   ├── index.ts               Plugin V2 (hook, dedupe sesi, compaction) + shim V1
│   ├── filters.ts             Semua kompresi murni: klasifikasi per-segment, format khusus, generik, grep/glob, JSON, token
│   ├── full-store.ts          Output penuh lokal per sesi: simpan, jendela baris (otf_fetch), pencarian keyword (otf_search)
│   ├── usage.ts               Laporan token tercatat untuk field usage otf_resume: agregat session_v2 + per-model dari opencode.db read-only
│   ├── rpc.ts                 Kontrak RPC statistik sesi untuk TUI part
│   └── tui.tsx                Penanda footer, toast, dan perintah /otf
├── test/                      96 test: filters.test.ts + plugin.test.ts (mock ctx V2/V1)
├── install.sh                 Installer curl | sh
├── package.json
└── README.md                  File ini
```

## Instalasi

```bash
curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh
```

Installer men-clone ke `~/.config/opencode/plugins/otf` (otomatis
ditemukan OpenCode, tanpa edit config dan tanpa `npm install`), lalu
verifikasi dengan `opencode plugin list` → harus ada baris `otf`, dan
footer prompt menampilkan `otf • safe`. Cara manual lewat config,
update, uninstall, dan semua opsi ada di
[docs/konfigurasi.md](docs/konfigurasi.md).

## Dokumentasi

Detail lengkap ada di folder [`docs/`](docs/) — README ini sengaja hanya
ringkasan. Isinya:

- [Panduan Penggunaan](docs/panduan-penggunaan.md) — cara kerja, penanda TUI, mode safe vs aggressive dengan contoh angka, tabel format, opt-in grep/glob
- [Referensi Tool Terdaftar](docs/tools.md) — **digenerate otomatis** dari skema registrasi (`npm run docs:gen`); jangan edit manual, CI gagal bila drift (`docs:check`)
- [Konfigurasi & Instalasi](docs/konfigurasi.md) — tiga cara pasang, verifikasi, update/uninstall, tabel opsi
- [Arsitektur](docs/arsitektur.md) — peta modul, alur hook, klasifikasi per-segment, dedupe sesi, batasan teknis
- [Troubleshooting](docs/troubleshooting.md) — tabel masalah instalasi dan perilaku yang tampak seperti bug (padahal normal)
- [Hasil Test & Verifikasi](docs/hasil-test.md) — bukti pengujian live, optimasi v0.2.0, dan batas proses pengujiannya

Lisensi: MIT ([LICENSE](LICENSE)); lisensi tambahan MITNC (MIT + No Claude) di [LICENSE-MITNC](LICENSE-MITNC).
