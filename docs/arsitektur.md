# Arsitektur OTF

## Peta modul

```
src/
  index.ts     Plugin V2 (setup, hook execute.before/after, dedupe sesi,
               hook compaction) + shim V1 server()
  filters.ts   Semua logika kompresi murni: klasifikasi command,
               compressor per format, generik, grep/glob, JSON,
               estimasi token, fingerprint dedupe
  rpc.ts       Kontrak RPC statistik sesi untuk TUI part
  tui.tsx      Penanda footer, toast, dan perintah /otf
test/
  filters.test.ts  Unit test kompresi per format
  plugin.test.ts   Wiring hook V2 (mock ctx) + shim V1 + dedupe/compaction
docs/
  hasil-test.md    Bukti pengujian live dan batas prosesnya
```

OTF adalah plugin server OpenCode dengan tiga part: server (`.`),
TUI (`./tui`), dan RPC (`./rpc`) — semuanya dari package
`@opencode/plugin` yang sama, tanpa dependensi runtime lain.

## Alur hook

1. `execute.before` mencatat command per call ID (peta `commandsByCall`,
   dibatasi 500 entri agar tidak bocor bila call tidak pernah selesai).
   Untuk tool non-shell (`grep`/`glob`), nama tool-nya sendiri dicatat
   sebagai pseudo-command agar jalur dedupe tetap punya identitas.
2. Command/tool dieksekusi normal — OTF tidak pernah men-rewrite command.
3. `execute.after` (status completed saja) membaca teks utama result,
   lalu memilih compressor berdasarkan tool:
   - `grep` → `compressGrepOutput` (kelompok per file, cap per file,
     baris error sesudah cap tetap diselamatkan),
   - `glob` → `compressGlobOutput` (kelompok per direktori),
   - lainnya (`shell`/`bash`) → `compressShellOutput`.
4. Hasil compressor dilewatkan dedupe sesi: bila sidik output
   (panjang + dua hash atas isi) sudah pernah muncul dalam cache sesi
   (maks. 50 entri, LRU sederhana) dan ukurannya selevel kandidat
   kompresi, output diganti penanda `session-dedupe` yang menyebut
   perintah asal, ukuran, dan sidiknya. Hook `compaction` mengosongkan
   cache ini, karena output lama mungkin sudah tidak ada di konteks.
5. Metadata `otf` disisipkan ke result (asli tool tidak disentuh), dan
   statistik sesi diteruskan ke TUI part lewat RPC (`updated`).
   Statistik RPC ter-scope per location: TUI part wajib mengirim
   `location` proyek secara eksplisit (query `location[directory]=`),
   karena panggilan tanpa location membaca bucket default yang kosong
   dan location yang terikat dari klien host terbukti malformed
   (HTTP 400 `Expected object at ["location"]` pada
   `POST /api/rpc/otf/stats` di log server). Bentuk location dari host
dinormalisasi ke `{directory}` di TUI karena antar versi core ia
berubah bentuk (objek ↔ string) dan server hanya menerima bentuk
objek. Statistik server itu **per sesi**: satu bucket per `sessionID`
(token `execute.after` selalu membawanya), dipersistensikan ke storage
plugin `statsBySession` dan ditulis balik tiap kompresi (record sesi
lama di-prune: maks. 100 sesi / umur 30 hari). Counter bucket juga
auto-reset tiap 24 jam (jendela bergulir dari kompresi pertama pada
jendela berjalan, `windowStartAt`): normalisasi terjadi saat muat
server dan saat bucket dibaca/ditulis, bucket lama tanpa
`windowStartAt` dijangkarkan ke `updatedAt` terakhirnya. Payload event `updated`
dan balasan RPC `stats` membawa `sessionID` bucket-nya; TUI membaca
sesi yang sedang dilihat (route/tab host, atau input slot footer
prompt) dan menyaring payload sesi lain, supaya footer sesi ini tidak
mengikuti sesi mana pun yang terakhir menulis. Key legacy kumulatif
`stats` dihapus storage sesudah migrasi — termasuk bila yatim karena
`statsBySession` sudah terisi lebih dulu. TUI me-retry terjadwal
sampai RPC tersambung. Sesudah OTF, core v2.6.4+
   memotong output tool yang masih panjang dari tengah (head+tail,
   penanda + file tersimpan) sesuai `tool_output` — jaring pengaman
   terakhir, bukan pengganti kompresi sadar-struktur OTF. Jalur soft
   (`webfetch`, `websearch`, tool plugin) tetap tidak dipotong OTF;
   potongan tengah untuk mereka kini datang dari core bila melewati
   batas tersebut.
6. Semua kegagalan di jalur ini ditelan (fail-open): output asli
   diteruskan apa adanya, hook tidak pernah menggagalkan tool call.

Shim V1 di export yang sama memakai mesin yang sama persis
(`compressShellOutput` + dedupe dengan cache milik closure
`server()`), jadi perilaku kedua versi tidak bercabang.

## Klasifikasi & kompresi (`src/filters.ts`)

- `classify()` memecah command gabungan pada `&&`/`||`/`;` di luar
  quote, lalu mengklasifikasikan tiap segmen; jenis yang dipakai adalah
  segmen non-generic **pertama**. Format yang dikenal: git
  status/log/diff, go test, cargo test/build, node test, pytest,
  go vet, traceback Python, listing, build generik, JSON generik,
  diagnostik Rust (`rustc`/`rustfmt`), `cargo bench`, dan `github-actions`.
- Compressor khusus bekerja per format (ringkasan sukses, detail gagal
  utuh). Bila hasilnya masih sangat panjang dan bukan kasus
  "gagal + safe", ia diteruskan ke kompresi generik
  (dedupe berurutan & warning, noise hanya pada sukses, potong baris
  raksasa, lalu head+tail dengan penyelamatan baris error ±60).
- Jaring pengaman global: hasil yang tidak lebih pendek dari teks
  (setelah strip ANSI) dibuang dan output asli dipakai.
- Estimasi token (`estimateTokens`) adalah heuristik kasar murni
  untuk metadata/footer — karakter CJK dihitung 1 token, sisanya
  ~4 char/token. Keputusan kompresi tetap berbasis baris/char.

## Keputusan desain

- **Mode safe sebagai default.** Yang dipadatkan pertama-tama adalah
  baris sukses/progress yang berulang; output gagal generik hanya
  dipotong pada ambang jauh (`max(4 × maxLines, 500)`), dan format
  khusus yang gagal tidak dipotong lagi di mode ini.
- **Tanpa dependensi runtime dan tanpa binary eksternal.** Semua
  parsing dilakukan dengan regex/state-machine kecil di TypeScript;
  deep-match hanya pada pola format yang dikenal.
- **Dedupe sesi adalah satu-satunya state lintas-panggilan** selain
  statistik — dan ia sengaja berumur pendek (LRU 50) serta mati saat
  compaction, supaya penanda dedupe tidak pernah menunjuk ke konten
  yang sudah hilang dari konteks.
- **`read` tidak pernah dikompresi.** Tool `grep`/`glob` bersifat
  opt-in karena outputnya memang daftar temuan, bukan isi file yang
  akan disalin persis untuk edit.

## Batasan teknis yang disadari

- **OTF hanya berlaku untuk agent utama; subagent tidak mewarisi hook.**
  Plugin terdaftar per sesi agent utama. Sesi anak hasil spawn subagent
  tidak menjalankan hook `execute.after` OTF, jadi output tool subagent
  tidak terkompresi dan laporan akhirnya masuk sesi utama tanpa filter. Ini penyebab utama
  kebocoran token yang dikeluhkan pengguna subagent, dan batasnya ada
  di core OpenCode (pewarisan hook ke sesi anak), bukan di plugin.
  Mitigasi dari sisi plugin tidak tersedia; lihat bagian Batasan di
  [docs/troubleshooting.md](troubleshooting.md).
- Jalur `session.shell` (perintah manual `!cmd` di TUI, background
  shell) tidak melewati hook `execute.after` tool, jadi tidak
  terkompresi — itu batas arsitektur OpenCode, bukan pilihan OTF.
- Estimasi hemat di footer/metadata memakai karakter (dengan
  estimasi token kasar menyertainya), bukan tokenizer model aktual.
- Ringkasan listing mengasumsikan baris-barisnya path tanpa spasi
  (output `find`/`tree`); listing detail ala `ls -la` yang kolomnya
  panjang sengaja dilepas ke jalur generik.
- Minify JSON hanya untuk satu dokumen JSON valid utuh; output
  campuran log+JSON tetap jalur generik.

## Kontrak urutan hook antar-plugin

Plugin-plugin di ekosistem ini tidak berkomunikasi langsung (tidak ada
RPC/event bus antar-plugin). Integrasinya lewat urutan hook OpenCode
yang harus dipertahankan:

1. **Memory** (`session.hook("context")`) — pertama: prune ringkasan
   compaction → auto-recall (suntik `event.system`) → gating tool
   `memory_*` → ukur budget (dengan cache sidik jari per sesi).
2. **Reviewer, deployer, builder, writer** (`session.hook("context")`) —
   deteksi niat dari teks user terakhir, lalu hapus tool berawalnya
   sendiri dari `event.tools`. Prefix (`reviewer_`, `deployer_`,
   `builder_`, `writer_`) saling disjoint, jadi urutan di antara
   keempatnya bebas. Writer hanya terdaftar bila `enabled: true`;
   `forceOn: true` membuat tool-nya selalu tampil.
3. **OTF** (`tool.hook("execute.after")`) — terakhir: kompresi output
   tool sesudah semua plugin lain selesai membaca hasil mentah. Builder
   juga membaca output shell mentah di `execute.after` untuk
   `builder_get_errors`; mode safe OTF mempertahankan baris error, jadi
   pembacaan itu tetap bekerja meski OTF berjalan duluan.

Helper `extractLatestUserText`/`collectText` adalah satu-satunya kode
yang disalin antar-plugin (memory, reviewer, deployer, builder, writer)
sebagai `src/context-text.ts` yang identik dan di-hash oleh test tiap
repo — ubah hanya lewat kelima repo sekaligus.

Mengubah urutan di atas memerlukan pembaruan kontrak ini di keenam repo
(otf, memory, reviewer, deployer, builder, writer).
