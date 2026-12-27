# Panduan Penggunaan OTF

Dokumentasi lengkap plugin **OTF (OpenCode Token Filter)**. Ringkasannya
ada di [README.md](../README.md); halaman ini menjelaskan cara kerja,
mode safe/aggressive, dan format-format yang dikompresi.

## Cara kerja

1. `execute.before` mencatat command shell per call ID.
2. Command dieksekusi normal di shell.
3. `execute.after` mengompresi teks hasil (`output`/`content`) lalu mengganti
   result tool-nya, sekaligus menyisipkan metadata `otf` (alasan, ukuran
   sebelum/sesudah, persen hemat). Metadata asli tool tidak disentuh.
4. Bila kompresi gagal karena sebab apa pun, output asli diteruskan —
   plugin tidak pernah menggagalkan tool call.

Selain kompresi per output, OTF juga mendedupe lintas panggilan: output
yang *persis sama* yang muncul lagi dalam satu sesi diganti penanda
sidik pendek (cache maks. 50 entri, dibersihkan saat compaction).

Format yang dikenal diperlakukan sesuai strukturnya (test, git, build,
`go vet`, traceback Python, diagnostik Rust `rustc`/`rustfmt`, `cargo
bench`, listing, JSON) — ringkasan sukses, detail gagal selalu utuh.

Tool yang isinya adalah tujuan panggilan — `webfetch`, `websearch`, dan
hasil tool plugin (`builder_*`, `reviewer_*`, `deployer_*`, `memory_*`,
`writer_*` bila ditambahkan ke opsi `tools`) — masuk jalur **soft**:
hanya minify JSON lossless, dedupe, dan pembersihan; isi tengahnya
tidak pernah dipotong head+tail oleh OTF.

Plugin ini tidak mengubah prompt, input tool, atau command yang
dijalankan. Kompresi hanya terjadi *setelah* eksekusi, pada teks hasil
tool yang dibaca model.

### Command yang mengandung `github-actions`

Bila command yang dijalankan mengandung kata `github-actions`,
outputnya diperlakukan sebagai output CI: baris progres massal
(Dowloading, Installing, Fetching, Resolving, Linking, Extracting,
Building, Compiling, Testing, Running, Analyzing, Packaging)
dibuang dan diganti header `[otf] N baris progres CI disembunyikan`,
sementara annotation CI (`::error`, `::warning`, `::fatal`,
`::debug`, `::info`) dan baris hasil lain dipertahankan utuh.

## Penanda di TUI

- **Footer prompt & layar awal:** `otf • safe` selama plugin aktif
  (`otf • aggressive` bila mode agresif, `otf • off` bila `enabled=false`).
- **Toast saat TUI dimuat:** "OTF aktif — output shell yang terlalu panjang
  akan dikompresi sebelum masuk konteks".
- **Perintah `/otf`:** menampilkan statistik sesi lewat toast (jumlah output
  dikompresi, total char sebelum→sesudah, alasan terakhir) — bisa juga dari
  command palette dengan judul "OTF: tampilkan statistik kompresi".

Statistik mengalir dari server part ke TUI part lewat RPC internal plugin
(`src/rpc.ts`), jadi footer selalu mengikuti keadaan terkini. Statistik
itu **per sesi**: footer hanya menampilkan angka sesi yang sedang
dilihat (sesi baru mulai dari nol), dan event sesi lain tidak menimpa
angka sesi ini. Counter statistik sesi auto-reset tiap 24 jam
(jendela bergulir dari kompresi pertama pada jendela berjalan), jadi
sesi yang sama tidak menumpuk angka selamanya. Statistik server
dipersistensikan per sesi (storage plugin, di-prune otomatis maks.
100 sesi / 30 hari) dan ditulis balik tiap kompresi, jadi angkanya
bertahan lintas restart server; bila panggilan pertama di TUI kalah
balapan dengan registrasi handler, TUI mencoba lagi satu kali jauh
ke depan (30 detik) selama belum pernah tersambung, lalu berhenti —
penolakan skema RPC 400 bersifat deterministik dan mengulanginya
hanya menambah noise log (terverifikasi: 33×400 + 1×500, 0 sukses
pada core 2.6.5). Angka footer tetap hidup dari payload event
`updated`.

> Catatan: setelah memasang/mengupdate OTF, **restart OpenCode** (atau
> `/reload`) supaya server membaca ulang `package.json` dan menemukan bagian
> TUI-nya. Tanpa restart, footer bisa belum muncul walaupun kompresinya
> sendiri sudah jalan.

## Mode safe vs aggressive

Diatur lewat opsi `mode` (default `"safe"`; nilai lain selain
`"aggressive"` selalu dianggap `"safe"`).

### Yang sama di kedua mode

- **Format khusus selalu diringkas dengan cara yang sama**, sukses maupun
  gagal — mode tidak mengubah cara format-format ini bekerja:

  | Kategori | Yang diringkas |
  |---|---|
  | `go test` | Hasil per paket/test yang lulus → satu baris ringkasan (`✓ go test lulus — 12 paket ok, 84 test pass, total 3.21s`). Kegagalan dan detailnya utuh. |
  | `cargo test` | Baris `test ... ok` → hitungan; bagian `failures:` dan `test result:` dipertahankan. |
| `cargo bench` | Baris benchmark lulus → hitungan ringkas; hasil `test result:` dipertahankan. |
| `rustc` / `rustfmt` | Diagnostic `error`/`warning`, lokasi file:baris, source snippet, help/note, dan diff rustfmt dipertahankan. |
  | `npm test` / jest / vitest / mocha / `bun test` | Baris `✓`/`PASS` per test → hitungan; ringkasan `Test Suites:`/`Tests:` dipertahankan. |
  | `pytest` | Progress titik-titik dan baris `PASSED` → hitungan; bagian `FAILED`/`ERROR` utuh. |
  | `git status` | Format panjang → ringkasan per kategori (staged/unstaged/untracked) per branch; semua baris hint `(use ...)` dibuang. |
  | `git log` | `--oneline` dipotong di 30 commit; format biasa → hash + subjek saja. |
  | `git diff` | Baris konteks tak berubah di luar 2 baris sekitar perubahan disembunyikan per hunk. |
  | build (`cargo build`, `go build`, `npm run build`, `tsc`, `make`) | Baris progress (`Compiling ...`, spinner, dsb.) yang massal dibuang; warning/error utuh. |
  | `go vet` | Diagnostik dikelompokkan dengan header jumlah per file; baris yang persis sama didedupe (`×N`). |
  | traceback Python | Frame diringkas: hanya 3 frame terakhir + baris exception dipertahankan. |
  | listing (`find`, `tree`, `ls`) | Path panjang dikelompokkan per direktori (jumlah + contoh nama). |
  | JSON (output generik) | Dokumen JSON valid di-minify whitespace-nya secara lossless sebelum pemotongan generik; JSON besar yang tetap besar sesudah minify diringkas jadi deskripsi bentuk. |

- **Pembersihan generik selalu berlaku** untuk output kandidat
  (≥ `minLines` baris **atau** ≥ `minBytes` byte): ANSI dibuang, `\r`
  progress dinormalkan, baris kosong berlebih dirapikan, duplikat
  berurutan ≥3 dijadikan `×N`, warning yang sama persis walau tidak
  berurutan juga di-`×N`-kan, dan baris sangat panjang (>4.000 char)
  dipotong jadi 2.000 char awal + 500 char akhir dengan penanda. Baris
  noise (spinner, `Downloading ...`, `Get:`/`Hit:` ala apt) hanya dibuang
  pada output **sukses** — pada output gagal baris noise dipertahankan,
  supaya konteks kegagalannya tidak berubah.
- **Output kecil tidak dipotong**: bila bukan format khusus dan berada di
  bawah `minLines` **dan** `minBytes`, output diteruskan apa adanya selain
  strip ANSI/`\r`.
- **Jaring pengaman**: hasil kompresi tidak pernah lebih panjang dari
  aslinya; kalau tidak hemat, output asli yang dipakai. Footer
  `[otf] hemat 68% (8234→2611 char, go-test)` hanya ditambah bila hematnya
  nyata (>150 char).
- Output dianggap **gagal** bila status tool error, ada baris
  `exit code` ≠ 0, atau (untuk command non-test) ada baris yang cocok
  dengan pola error (`FAIL`, `panic:`, `error:`, `Traceback`,
  `AssertionError`, `BUILD FAILED`, `fatal:`, `✗`, dst.).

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
aggressive tidak membuang baris error begitu saja — risikonya adalah
konteks *non-error* di tengah yang hilang lebih awal, dan di output yang
luar biasa panjang baris error di tengah yang jumlahnya jauh melampaui
kuota penyelamatan bisa terlewat.

### Contoh angka (dengan default `maxLines=120`, `headLines=60`, `tailLines=40`)

- **`seq 1 300` (sukses, 300 baris):** kedua mode sama — 60 baris awal +
  penanda 200 baris dihilangkan + 40 baris akhir.
- **Script gagal 300 baris (exit code 1):** `safe` meneruskan ±300 baris
  (hanya dibersihkan) karena ambangnya 500 baris; `aggressive` memotongnya
  jadi 60 + penanda (+ baris error yang diselamatkan) + 40.
- **Script gagal 600 baris:** kedua mode memotong — `safe` pun sudah
  melewati ambang 500 barisnya.
- **`go test` gagal dengan stack trace panjang:** ringkasan khususnya sama
  di kedua mode. Bila ringkasannya masih >120 baris, `safe` membiarkannya
  utuh, `aggressive` memotongnya lagi secara generik.
- **Build gagal dengan ribuan baris `Compiling ...`:** baris progress-nya
  dibuang oleh kompresi khusus build di **kedua** mode; mode hanya
  berpengaruh bila sisa outputnya masih > `maxLines`.

### Memilih mode

- **`safe`** — rekomendasi umum, terutama saat debugging: konteks
  kegagalan dipertahankan sejauh mungkin, hemat tetap besar karena baris
  sukses/progress yang berulanglah yang diringkas.
- **`aggressive`** — cocok untuk log CI/build yang panjang dan berulang,
  output gagal yang rutin, atau saat budget token ketat. Kamu menerima
  risiko konteks tengah hilang lebih cepat (baris error tetap diselamatkan
  dalam kuota di atas).

Mode berinteraksi dengan opsi lain: ambang `safe` dihitung dari
`maxLines` (`max(4 × maxLines, 500)`, jadi menaikkan `maxLines` ke 200
membuat ambang gagalnya 800 baris), dan `headLines`/`tailLines`
menentukan berapa banyak awal/akhir yang dipertahankan saat pemotongan
terjadi di mode mana pun.

## Output penuh lokal: `otf_fetch` / `otf_search` / `otf_resume`

Setiap output yang dikompresi disimpan utuh sebagai teks lokal di
`tool-output/otf/<sessionID>/<id>.txt` (maks 100 file per sesi, umur
30 hari, maks 8 MB per file) dan footer hasil terkompresi membawa
satu baris pointer `[otf-ref:<id>]`. Isi penuh **tidak pernah**
didorong otomatis ke konteks — hanya tool ini yang bisa mengambilnya,
selalu atas permintaan eksplisit:

- **`otf_fetch {id, fromLine?, count?, sessionID?}`** — satu jendela
  baris dari output tersimpan (maks 200 baris / 16K karakter).
- **`otf_search {query, limit?, sessionID?}`** — pencarian substring
  case-insensitive atas file tersimpan sesi itu (100 file terbaru,
  anggaran baca 8 MB, maks 20 match). Hasilnya hanya id ref + nomor
  baris + cuplikan pendek; `truncated` jujur bila berhenti karena
  batas. Query kosong ditolak; tak ketemu sukses dengan match kosong.
- **`otf_resume {sessionID?, limit?}`** — daftar output tersimpan
  sesi itu (id, ukuran, baris, waktu) plus blok state ringkas,
  dan field `byTool`: counter kompresi per-tool sesi itu
  (jumlah, char sebelum/sesudah; maks 8, sisa terbesar lebih dulu)
  — sumber angka yang sama dengan field `byTool` di RPC `stats`.

Opsi `keepFullOutput: false` mematikan penyimpanan ini (perilaku lama:
hanya teks terkompresi, tanpa pointer).

## Laporan token tercatat: `otf_usage` (opt-in, gated)

Hanya terdaftar bila opsi plugin `usage: true` diset — default mati,
jadi sesi biasa tidak menanggung skema tambahan. `otf_usage
{sessionID?, dbPath?}` melaporkan token/cost **tercatat** (bukan
estimasi hemat karakter OTF) dari `opencode.db` read-only: agregat
server per sesi (`session_v2`: input/output/reasoning/cache
read/write/cost), rasio cache-hit `cache_read/(input+cache_read)`,
dan rincian per model dari agregasi pesan assistant. Db/python3
tidak tersedia atau sesi tak dikenal dilaporkan apa adanya lewat
`ok:false`/baris penjelas — kompresi tidak pernah terganggu karenanya.

## Tool grep/glob (opt-in)

Secara default hanya output tool `shell`/`bash` yang diproses. Tambahkan
`"grep"` dan/atau `"glob"` ke opsi `tools` untuk ikut meringkas output
kedua tool itu: hasil grep dikelompokkan per file (maks. 10 match per
file, baris error sesudahnya tetap diselamatkan), hasil glob panjang
dikelompokkan per direktori. Tool `read` sengaja tidak pernah
termasuk: isinya dipakai model untuk menyusun edit yang persis, dan
memotongnya berbahaya.
