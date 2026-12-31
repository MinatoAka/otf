# Hasil Test & Demo OTF

Dokumentasi hasil pengujian OTF (OpenCode Token Filter) **v0.6.0**,
diperbarui 19 Desember 2026. Semua angka di halaman ini berasal dari output asli —
footer `[otf] hemat ...%` yang ditulis plugin itu sendiri, bukan hitungan manual.

## Ringkasan hasil

| Jenis pengujian | Hasil |
|---|---|
| Unit test filter kompresi (`test/filters.test.ts`) | ✅ 46/46 lolos |
| Wiring hook plugin V2 + shim V1 + statistik RPC dengan mock context (`test/plugin.test.ts`) | ✅ 14/14 lolos |
| Penanda TUI di footer (`otf • safe`, toast, perintah `/otf`) | ✅ terverifikasi live di TUI asli (`opencode --standalone` lewat pty) — teks `otf • safe` muncul di baris status footer prompt |
| Typecheck (`npm run typecheck`) | ✅ bersih |
| CI GitHub Actions (`npm ci` + test + typecheck) | ✅ passing — lihat badge CI di README / [daftar run](https://github.com/MinatoAka/otf/actions) |
| Load di server OpenCode asli (V2.5.1) | ✅ terverifikasi, `opencode plugin list` menampilkan `otf` |
| Demo live lewat tool `shell` sesi OpenCode | ✅ 5 skenario, di bawah |

## Demo live di sesi OpenCode

Kelima demo ini dijalankan sebagai tool call `shell` biasa di sesi OpenCode
yang memasang OTF — jadi yang tampil di bawah adalah persis teks yang sampai
ke LLM sebelum/sesudah kompresi.

### 1. Output generik panjang — `seq 1 300`

300 baris angka dipotong head+tail:

```
1
2
…
60
… [otf] 200 baris dihilangkan dari total 300 baris …
261
262
…
300
[otf] hemat 65% (1092→383 char, generic-truncate)
```

### 2. `go test -v` semua lulus (40 test)

Sebelum (2.103 char, pola berulang untuk tiap test):

```
=== RUN   TestKasus01
--- PASS: TestKasus01 (0.00s)
=== RUN   TestKasus02
--- PASS: TestKasus02 (0.00s)
… (40×)
PASS
ok  	demo2	0.012s
```

Sesudah kompresi — seluruh output:

```
✓ go test lulus — 1 paket ok, 40 test pass, total 0.01s
[otf] hemat 97% (2103→55 char, go-test)
```

### 3. `go test -v` dengan 1 kegagalan — error tetap utuh

Satu test sengaja dibuat gagal (`t.Fatal("sengaja gagal: angka 7 sial")`),
39 test lain lulus. Output sesudah kompresi:

```
✗ go test gagal — 0 paket ok, 1 test gagal, 39 test pass
    x_test.go:9: sengaja gagal: angka 7 sial
--- FAIL: TestKasus07 (0.00s)
FAIL
FAIL	demo2	0.032s
FAIL
exit:1
[otf] hemat 92% (2160→166 char, go-test)
```

Pesan error, posisi file:baris, dan semua baris `FAIL` dipertahankan —
yang dibuang hanya 39 baris `--- PASS`.

### 4. `git status` format panjang

Dengan 1 file staged, 1 belum ter-stage, 1 untracked. Format panjang khas
git berisi banyak baris hint `(use "git add" ...)` yang selalu sama.

Sesudah kompresi:

```
git status — branch main
staged (1):
  staged.txt
unstaged (1):
  a.txt
untracked (1):
  untracked.txt
[otf] hemat 74% (399→102 char, git-status)
```

### 5. Log duplikat berurutan (retry)

100 baris identik `koneksi timeout, coba lagi...` menjadi satu baris:

```
koneksi timeout, coba lagi... ×100
retry selesai: tetap gagal
[otf] hemat 98% (3027→61 char, generic-cleanup)
```

## Tabel hemat

| Skenario | Sebelum | Sesudah | Hemat | Alasan (dari footer plugin) |
|---|---|---|---|---|
| `seq 1 300` | 1.092 char | 383 char | 65% | `generic-truncate` |
| `go test -v` 40 lulus | 2.103 char | 55 char | 97% | `go-test` |
| `go test -v` 1 gagal, 39 lulus | 2.160 char | 166 char | 92% | `go-test` |
| `git status` panjang | 399 char | 102 char | 74% | `git-status` |
| Log retry 100 baris sama | 3.027 char | 61 char | 98% | `generic-cleanup` |

Angka "sesudah" adalah ukuran ringkasan yang tidak masuk hitungan footer
statistiknya sendiri (±50 char) — tetap orde yang sama.

## Cara reproduksi

Pasang OTF (lihat bagian Instalasi di README), lalu di sesi OpenCode minta
model menjalankan command-command ini lewat tool shell:

```bash
seq 1 300
```

Demo `go test` (membuat modul dengan 40 test):

```bash
mkdir -p /tmp/otfdemo && printf 'module demo\ngo 1.22\n' > /tmp/otfdemo/go.mod
printf 'package demo\n' > /tmp/otfdemo/x.go
{ printf 'package demo\nimport "testing"\n'
  for i in $(seq 1 40); do printf 'func TestKasus%02d(t *testing.T) {}\n' $i; done
} > /tmp/otfdemo/x_test.go
go test -v ./...   # jalankan dari /tmp/otfdemo
```

Demo duplikat:

```bash
for i in $(seq 1 100); do echo "koneksi timeout, coba lagi..."; done
```

Test otomatis (tanpa OpenCode):

```bash
npm test            # 60 test (46 filters + 14 plugin)
npm run typecheck   # tsc --noEmit
```

Penanda TUI: buka TUI baru (`opencode --standalone` untuk server privat
fresh) — footer prompt harus menampilkan `otf • safe` (atau `otf • aggressive`
mengikuti mode). Detail hemat sesi ditampilkan perintah `/otf` lewat toast.
Catatan: TUI yang
terhubung ke server service lama yang sudah jalan sejak sebelum update perlu
restart supaya daftar plugin (termasuk export `./tui`) dibaca ulang.

## Optimasi v0.2.0

Setelah audit menyeluruh, OTF ditambah optimasi berikut — total test
menjadi **41** (sebelumnya 29), typecheck tetap bersih:

- **Dedupe lintas panggilan**: output yang persis sama dalam satu sesi
  diganti penanda sidik pendek pada panggilan berikutnya; cache
  dibersihkan pada compaction. Teruji lewat wiring V2 (termasuk jalur
  compaction-nya) dan shim V1 berbagi mesin yang sama.
- **Klasifikasi per-segment**: command gabungan dinilai per segmen
  (`&&`/`||`/`;` di luar quote), jenis dari segmen non-generic pertama.
- **Format baru**: `go vet` (pengelompokan + dedupe diagnostik),
  traceback Python (3 frame terakhir + exception), listing `find`/
  `tree`/`ls` (grup per direktori), dan minify JSON lossless.
  Dua hal ketahuan test saat pengembangan: header ringkasan go vet
  hanya aktif bila penghematannya positif (output kecil dibiarkan
  apa adanya oleh jaring pengaman panjang), dan output glob di bawah
  ambang `maxLines` memang passthrough yang benar.
- **Dedupe warning non-berurutan** di jalur generik (≥3 kemunculan
  persis → `×N`), dan estimasi token (`beforeTokens`/`afterTokens`)
  pada metadata hasil.
- **Opt-in `grep`/`glob`**: output kedua tool bawaan bisa ikut
  diringkaskan per file/direktori bila ditambahkan ke opsi `tools`
  (default tetap `shell`,`bash`; `read` sengaja tidak pernah
  termasuk karena isinya dipakai untuk menyusun edit).

## Optimasi v0.3.0

- **Compressor `git --stat`**: daftar file pada `git diff/show/log --stat`
  diringkas (15 file pertama + hitungan sisanya), baris ringkasan
  "N files changed" dan baris error selalu dipertahankan.
- **Dedupe baris log tersebar**: baris identik non-berurutan yang muncul
  ≥5× diringkas jadi `×N` di jalur generik. Baris penutup kurung (`}`,
  `]`, dst) tidak pernah disentuh karena posisinya bermakna struktural.
- **Baris raksasa lebih ringkas**: ambang potong turun dari 4000 ke 2000
  char (kepala 1200 + ekor 300).
- Demo live terverifikasi dengan config terpasang terbaru: `seq 1 200`
  → `[otf] hemat 55% (730→330 char, generic-truncate)` dengan pola
  kepala 45 + ekor 30 baris (config `maxLines: 90`).

## Optimasi v0.4.0 — jangkauan tool diperluas

- **Wildcard nama tool**: pola berawalan `*` cocok sebagai prefix
  (`builder_*`, `reviewer_*`, `deployer_*`, `memory_*`), di samping nama
  persis. Config terpasang kini mencakup `shell`, `bash`, `grep`, `glob`,
  `execute`, `websearch`, `webfetch`, dan wildcard plugin di atas.
- **Jalur soft untuk tool plugin & `webfetch`**: hanya minify JSON
  lossless, dedupe, pembersihan ANSI/CR, dan pemotongan baris raksasa —
  isi tengah **tidak** pernah dipotong head+tail, karena isinya adalah
  tujuan panggilan tool tersebut.
- **Blocklist keras**: `read`, `edit`, `write`, `question`, `skill`
  tidak pernah dikompresi walau masuk daftar `tools` — berlaku di jalur
  V2 maupun shim V1. Diuji eksplisit (`matchTool` menolak semuanya,
  termasuk pola `*`).

## Optimasi go-utils v1.1.6 (Des 2026)

Pengujian nyata ini dijalankan sambil mengaudit dan mengoptimasi repository
`github.com/MinatoAka/go-utils` dari versi `dc3fa9d` sampai rilis `v1.1.6`.
Pekerjaan dilakukan melalui tool `shell` biasa, jadi hasil ringkasan yang tercatat
di bawah melewati hook OTF dan benar-benar sampai ke konteks LLM setelah
kompresi.

### Perubahan yang diverifikasi

- **`json/json.go`**: write normal dan pretty berubah menjadi encode streaming
  langsung ke file temp melalui `json.Encoder` pada helper `writeAtomic`, tanpa
  menahan seluruh `[]byte` hasil marshal di RAM.
- **`console/console.go`**: `fmt.Printf("%c")` per-karakter diganti dengan
  buffer `[utf8.UTFMax]byte` yang dipakai ulang lewat `os.Stdout.Write`, agar
  rune Unicode tetap ditulis dengan benar tanpa alokasi format per karakter.
- **`currency/currency.go`**: loop tujuh `strings.ReplaceAll` pada penghapusan
  whitespace di `parseNumericString` diganti satu `strings.NewReplacer`, menjaga
  output numerik lama dengan lebih sedikit alokasi.
- API publik ketiga paket tidak berubah; tidak ada dependensi eksternal baru.

### Hasil live dan verifikasi

| Kegiatan | Sebelum OTF | Sesudah OTF | Hemat | Alasan |
|---|---:|---:|---:|---|
| Baseline `go test ./...` awal | belum direkam | ringkasan 388→138 char | 64% | `go-test` |
| `git show HEAD:json/json.go` | 3227 char | 1705 char | 47% | `generic-truncate` |
| Sesudah optimasi JSON + console | 530 char | 255 char | 52% | `go-test` |
| `git diff` lengkap | 9110 char | 2459 char | 73% | `git-diff-context` |
| Verifikasi semua paket sesudah currency | 301 char | 41 char | 86% | `go-test` |
| Tes terakhir | 313 char | 38 char | 88% | `go-test` |

Angka ini bukan simulasi: tidak ada proses yang memasang library lokal lewat
`replace` ke klien; perubahan diuji langsung pada repository `go-utils`, lalu
dikomit dan dirilis sebagai tag `v1.1.6`.

Verifikasi final lokal:

```
go test ./... — 6 paket ok
go vet ./... — bersih
gofmt -l . — tidak ada output
```

## Catatan proses pengujian

- Demo live di atas melewati jalur tool `shell` model (`execute.before`/
  `execute.after`) — jalur yang memang dikompresi OTF. Jalur `session.shell`
  (`!cmd` manual di TUI) tidak melewati hook ini; lihat bagian
  "Batasan yang diketahui" di README.
- Pengujian turn LLM end-to-end memakai model lokal sempat dicoba
  (Ollama, lalu llama.cpp langsung), tetapi perangkat pengujian hanya
  mampu memproses ±2,2–14 token/detik (prefill), sehingga satu turn
  OpenCode penuh tidak selesai dalam batas waktu yang wajar. Setup model
  lokal itu sudah dihapus pada 17 Desember 2026 (tidak layak jadi model
  utama; `small_model` kembali ke default provider). Sebagai gantinya,
  wiring hook diuji dengan mock context V2/V1 yang meniru persis bentuk
  event server, dan pemuatan plugin diverifikasi di server OpenCode asli.
- Output kecil (default < 25 baris dan < 1.200 char; config terpasang
  sekarang 15 baris / 800 char) dan output gagal pada command generik di
  bawah ambang panjang **tidak** diubah sama sekali — mode aman memang begitu.
  Demo live di halaman ini direkam dengan config default saat itu
  (kepala 60 + ekor 40); config terpasang kini lebih ketat
  (`maxLines: 90`, kepala 45 + ekor 30).

## Jejak per versi

### v0.7.0 — statistik per sesi (2026-12-20)

- Bucket per `sessionID` di storage plugin (`statsBySession`), prune
  maks. 100 sesi / umur 30 hari; migrasi sekali dari key kumulatif
  lama. Suite penuh saat rilis: tests 69, pass 69, fail 0;
  typecheck bersih; CI run sukses.

### v0.7.1 — footer terikat sesi yang dilihat (2026-12-21)

Temuan live dari storage plugin (`kv` opencode.db): bucket tersimpan
71 kompresi untuk satu sesi berumur panjang, key legacy `stats`
(53 kompresi kumulatif) tertinggal yatim karena migrasi hanya jalan
bila `statsBySession` belum ada, dan TUI menerapkan payload `updated`
sesi mana pun. Perbaikan:

- Payload event `updated` dan balasan RPC `stats` kini membawa
  `sessionID` bucket-nya.
- TUI membaca sesi yang dilihat dari route/tab host dan input slot
  footer prompt, mengoperkannya ke RPC `stats`, dan menyaring payload
  event sesi lain.
- Key legacy `stats` selalu dihapus sesudah setup — termasuk kasus
  yatim — teruji pada mock storage.
- Suite: tests 69 (+2 assertions sessionID/cleanup pada test
  statistik yang ada), pass 69, fail 0; typecheck bersih.

### v0.7.2 — auto-reset harian counter statistik (2026-12-21)

- Bucket statistik kini membawa `windowStartAt`; counter
  (`compressed`, `beforeChars`, `afterChars`, `lastReason`)
  dinolkan otomatis bila jendela 24 jam sejak kompresi pertama pada
  jendela berjalan sudah lewat. Normalisasi terjadi saat muat server,
  saat bucket dibaca RPC, dan saat kompresi baru ditulis — tidak ada
  jalur yang mengembalikan angka jendela kemarin.
- Bucket lama tanpa `windowStartAt` dijangkarkan ke `updatedAt`
  terakhirnya (bukan ke waktu muat), sehingga bucket yang memang
  sudah >24 jam tidak tampil lagi dengan angka kemarin.
- Test baru `auto-reset harian` memverifikasi tiga kasus persis:
  bucket format lama 25 jam -> nol; bucket format lama 1 jam -> utuh;
  bucket berjendela 25 jam -> nol saat dibaca.
- Suite: tests 70, pass 70, fail 0; typecheck bersih.

### v0.7.3 — hentikan spam retry RPC stats yang selalu 400 (2026-12-22)

Pemeriksaan lanjutan log server (agregasi, bukan dump): POST
`/api/rpc/otf/stats` tercatat 34 kali — 33×400 + 1×500, **0 sukses**.
Attempt ber-location ditolak `Expected object at ["location"]`,
attempt tanpa location ditolak `Expected Rpc.Input`. Footer tetap
hidup karena payload event `updated`, bukan karena RPC.

- Refresh TUI kini **satu percobaan ber-location per pemicu** (event
  baru, perintah `/otf`, ganti sesi). Tidak ada lagi 3 ronde × 2
  attempt dan tidak ada lagi retry 1500 ms berulang.
- Bila belum pernah tersambung sama sekali, satu percobaan ulang
  dijadwalkan 30 detik kemudian (handler bisa belum terdaftar saat
  start); sesudah pernah tersambung, kegagalan tidak dijadwalkan
  ulang — pemicu berikutnya yang mencoba lagi.
- Suite: tests 70, pass 70, fail 0; typecheck bersih.

### v0.8.0 — pointer otf-ref + otf_fetch/otf_resume (tanpa kebocoran) (2026-12-22)

- Output penuh hasil kompresi kini disimpan lokal sebagai file teks
  (`tool-output/otf/<sessionID>/<id>.txt`, prune 100 file/30 hari per
  sesi) dan footer hasil menyertakan pointer satu baris
  `[otf-ref:<id>]`. Isi penuh **tidak pernah** didorong ke konteks
  otomatis — hanya satu baris pointer (id + jumlah baris).
- Tool baru `otf_fetch {id, fromLine, count}` mengembalikan satu
  jendela baris yang diminta eksplisit (maks. 200 baris / 16K char),
  dan `otf_resume` mendaftar isi tersimpan sesi dengan state-block
  ≤2.048 char. Opsi `keepFullOutput: false` mematikan penyimpanan
  dan pointer (perilaku lama).
- Test baru membuktikan: pointer ada di footer, baris tengah yang
  dibuang tidak ikut di output terkompresi, fetch hanya
  mengembalikan jendela yang diminta, dan id tak dikenal gagal jujur.
- Suite: tests 71, pass 71, fail 0 (duration_ms 5990.362289);
  typecheck bersih.

### v0.9.0 — jalur historis (context) + json-shape (2026-12-22)

Catatan API jujur: hook `experimental.chat.messages.transform`
tidak ada di SDK 2.6.4 yang terpasang (0 kemunculan di seluruh
`.d.ts`), jadi jalur kedua diimplementasikan lewat hook `context`
yang memang ada — semantiknya sama (tekan tool-result historis
tepat sebelum request), tanpa mengarang API.

- **Jalur historis (`context`)**: tool-result lama di riwayat yang
  belum terkompresi (tanpa penanda `[otf`), cocok `matchTool`,
  lewat ambang kandidat, dan bukan hasil terakhir ditekan dengan
  kompresor yang sama + pointer `otf-ref`. Idempotent; `read` tetap
  blokir keras; kegagalan di jalur ini tidak menggagalkan request.
  Test membuktikan kelimanya: historis terkompresi, sudah-berpenanda
  utuh, `read` utuh, pendek utuh, hasil terakhir utuh.
- **json-shape**: JSON array/objek besar yang tidak hemat di-minify
  kini diringkas jadi deskripsi bentuk (kolom + tipe, jumlah baris,
  bentuk unik, 2 sampel) — bukan head+tail yang membuat model tidak
  bisa membedakan 500 record dari 5. Array <20 baris dan skalar
  tidak berubah.
- Suite: tests 73, pass 73, fail 0 (duration_ms 6459.781508);
  typecheck bersih.

### v0.9.1 — persist statistik merge-before-persist (2026-12-22)

Temuan live per sesi: sesi ChronosPrem outputnya terkompresi nyata
(48 kandidat shell terkompresi sesudah reset 19:55, 93 file
`otf-ref` tertulis 22:27–22:52) tetapi bucket statistiknya 0 dan
`updatedAt` macet di 21 Des — footer sesi itu membaca angka kosong.

- **Akar**: `persistStats` menulis seluruh map dari snapshot
  in-memory tiap closure `setup()`. Snapshot sesi lain yang basi
  menimpa bucket yang baru ditulis closure/proses lain.
- **Fix**: merge-before-persist — baca KV terbaru, pilih bucket
  per sesi berdasar `(windowStartAt, updatedAt, compressed)`
  (jendela lebih baru = reset harian lebih baru), perbarui memori,
  baru tulis gabungan; rantai promise module-level menserialkan
  persist antar-closure. Antar-proses jendela balapan baca-tulis
  menyusut jadi sesaat (storage SDK tidak menyediakan CAS).
- Test baru `persist dua setup bersamaan` mereproduksi bug ini
  persis sebelum fix (`ses-b` hilang: `0 !== 1`) dan hijau sesudah.
- Suite: tests 74, pass 74, fail 0 (duration_ms 4722.979269);
  typecheck bersih.

### v0.10.0 — otf_search: pencarian keyword di output penuh lokal (2026-12-23)

- **Baru `otf_search {query, sessionID?, limit?}`**: substring
  case-insensitive atas file output penuh tersimpan milik sesi itu
  (100 file terbaru, anggaran baca 8 MB, maks 20 match). Yang
  kembali hanya id ref + nomor baris + cuplikan ≤300 char per
  match, plus `scannedFiles`/`truncated` yang jujur; isi penuh
  tetap hanya lewat `otf_fetch` eksplisit. Query kosong ditolak
  (`ok:false`), tak ketemu sukses dengan match kosong.
- Test baru membuktikan: baris tengah yang tidak masuk konteks
  terkompresi ketemu via pencarian dengan ref yang benar, limit
  dihormati (flag `truncated` menyala), dan hasil sesi lain tidak
  bocor. Nama sesi unik per run supaya antar-run tidak saling
  mencemari (full-store ditulis ke disk nyata).
- Suite: tests 76, pass 76, fail 0 (duration_ms 6844.792341);
  typecheck bersih.

### v0.11.0 — statistik per-tool (byTool) (2026-12-23)

- **Bucket statistik kini mencatat per-tool** secara inkremental
  (`count`, `beforeChars`, `afterChars`; maks 32 tool per sesi,
  yang terkecil dibuang) di satu titik `recordCompression` yang
  dipakai jalur `execute.after` dan jalur historis sekaligus.
  Reset harian turut mengosongkan `byTool`; bucket lama tanpa
  field ini dimuat sebagai kosong (parse defensif di muat dan di
  merge-persist).
- **Diekspos** sebagai `byTool` (maks 8, terbesar char-sesudahnya
  lebih dulu) di balasan RPC `stats` dan payload `otf_resume` —
  menjawab "tool mana yang paling banyak makan/sisa konteks"
  per sesi tanpa membaca ulang riwayat.
- Test baru membuktikan pencatatan per sesi di kedua permukaan
  itu, dan bentuk stats kosong kini menyertakan `byTool: []`.
- Suite: tests 77, pass 77, fail 0 (duration_ms 11425.800256);
  typecheck bersih.

### v0.11.1 — kalibrasi divisor estimator token 4 → 3 (2026-12-25)

- **Pengukuran** atas `opencode.db` lokal (metode sama dengan
  kalibrasi memory v0.11.1): prosa polos 3.83 char/token,
  konten campuran kode/JSON/log berbobot 3.0-3.5 char/token
  lintas model. Output tool yang menjadi input estimator ini
  masuk kategori campuran, jadi divisor diganti 4 → 3 di
  `estimateTokens` (`src/filters.ts`). Persentase hemat di
  footer berbasis char sehingga tidak berubah; yang berubah
  hanya angka token pada metadata/footer.
- Test yang ada diperkuat satu asersi eksak
  (`estimateTokens("a"×300) === 100`).
- Suite: tests 77, pass 77, fail 0 (duration_ms 3354.091249);
  typecheck bersih.

### v0.11.2 — execute dikecualikan dari dedupe sesi (2026-12-26)

Bug tercatat di memory global (`harness-tool-bugs-2026-12`):
hasil Code Mode `execute` yang identik berulang diganti penanda
dedupe OTF sehingga data baru bisa tersembunyi di balik notice.
Perbaikan: `dedupe()` di `execute.after` dan jalur historis
melewatkan tool `execute` — hasil query terstruktur selalu
dikembalikan utuh (tetap dikompresi normal), sementara dedupe
shell/grep/glob tidak berubah. Test regresi membuktikan output
execute kedua kali identik dengan pertama, tanpa penanda.

- Suite: tests 78, pass 78, fail 0 (duration_ms 8164.354685);
  typecheck bersih.

## v0.11.3 — skema output ketiga tool (perbaikan Code Mode)

- `otf_fetch`, `otf_resume`, dan `otf_search` kini mendeklarasikan
  skema `output` (objek dengan `ok` wajib + properti tambahan bebas).
  Tanpa itu, pemanggilan lewat Code Mode (`execute`) gagal dengan
  “declared output without an output schema” padahal pemanggilan
  native bekerja — bentuk hasil dan perilaku tool tidak berubah.
- Assertion regresi di test registrasi: ketiga tool wajib membawa
  skema output bertipe object.

Suite: tests 78, suites 21, pass 78, fail 0 (duration_ms 6957.213696); typecheck bersih.

## v0.12.0 — otf_usage gated: laporan token/cost tercatat per sesi

- Tool baru `otf_usage` hanya terdaftar bila opsi plugin `usage:true`
  (default mati, nol beban skema sesi biasa); membawa skema
  input+output seperti tiga tool lama.
- Sumber data: opencode.db read-only via subprocess python3 (pola
  plugin memory) — agregat server `session_v2` + agregasi SQL per
  model atas pesan assistant + rasio cache-hit; semua angka tercatat,
  dilabeli per sumber, terpisah dari estimasi divisor hemat karakter.
- Gagal membuka db/python3 atau sesi tak dikenal → `ok:false` /
  penjelasan apa adanya (fail-open). Probe live ke db sesi aktif cocok
  dengan agregat server (cost USD 0.127367; cache-hit 75,9%).
- Test baru: gating opsi resolveOptions, formatter + rasio cache-hit,
  registrasi gated di plugin (mock ctx).

Suite: tests 84, suites 23, pass 84, fail 0 (duration_ms 7228.313226); typecheck bersih.

## v0.12.1 — usage pindah ke field otf_resume (tool gated dicabut)

- Tool `otf_usage` v0.12.0 dicabut: skema tool aktif kembali 3 tool
  (2.711 char terukur, tanpa tambahan 803 char versi gated). Alasan
  tercatat: tool gated tetap menagih skema selalu-aktif di setiap
  sesi selama opsi menyala.
- Laporan usage kini field `usage` pada hasil `otf_resume` (dihitung
  saat resume dipanggil, timeout 15 dtk, fail-open ke field
  `usageError`); path db bisa di-override env `OPENCODE_OTF_USAGE_DB`.
- Smoke live resume ke db sesi aktif: tiga tool terdaftar, cache-hit
  75,9%, cost USD 0.127367.

Suite: tests 83, suites 23, pass 83, fail 0 (duration_ms 6354.414476); typecheck bersih.

## v0.12.2 — label estimasi token + peringatan anggaran baris

- Metadata kompresi pada kedua jalur (execute.after + shim V1) kini
  membawa `tokenSource: "estimated"`: `beforeTokens`/`afterTokens`
  adalah keluaran estimator lokal (~3 char/token), bukan angka
  terukur provider — angka terukur tetap hanya dari `usage`
  (`otf_resume`, opencode.db).
- Peringatan anggaran terlihat: hasil kompresi yang barisnya
  ≥90% `maxLines` ditandai `△ mendekati batas output (x/y baris)`
  pada output + `budgetNearLimit: true` di metadata.
- Test baru: peringatan anggaran (maxLines 100 → △ + metadata)
  dan asersi `tokenSource`/`budgetNearLimit` pada jalur dedupe.

Suite: tests 84, suites 23, pass 84, fail 0 (duration_ms 696.866826
dari log CI run 52435773474); typecheck bersih (CI).

### v0.12.3 — nudge disiplin tool (△ disiplin) (2026-12-29)

- Helper murni `disciplineNudge(command)` di `src/filters.ts`: pola
  shell yang punya padanan tool khusus ditandai satu baris advisory
  pada outputnya sendiri di kedua jalur hook (V2 `execute.after` +
  V1 `tool.execute.after`), termasuk saat output tidak terkompresi
  (`!res.changed`) — metadata `disciplineNudge: true` pada jalur
  terkompresi. Tidak pernah memblokir/mengubah command.
  - Baca file via shell: segmen pertama `cat|head|tail <file>`
    (tanpa redirect tulis/heredoc/`-f`/`--follow`) atau `sed`
    cetak-rentang tanpa `-i` -> diarahkan ke tool `read`.
  - Suite penuh lokal: segmen mana pun `go test ...` tanpa `-run`,
    `npm|pnpm|yarn|bun test`, `pytest`/`cargo test` polos tanpa
    target -> diarahkan ke `builder_test_cmd`/CI.
  - Bentuk terarah (path/filter/nama test) dan pengecualian sah
    tidak ditandai. Terverifikasi live: nudge terpicu pada
    pemakaian `sed`/`npm test` sesi berjalan sendiri.
- Test baru (4): 3 unit `disciplineNudge` (pola kena, pengecualian
  sah bersih, suite vs terarah) + 1 integrasi plugin (nudge menempel
  pada output kecil tak terkompresi; command tertib bersih).

Suite: tests 88, suites 24, pass 88, fail 0 (duration_ms
8600.510466 lokal, log suite penuh); typecheck bersih.

### v0.12.4 — perbaiki false-positive nudge dari prosa ber-pipe (2026-12-29)

- Scan suite pada `disciplineNudge` kini hanya memecah segmen pada
  `&&` dan `;`, bukan `|`: teks prosa di dalam kutip/heredoc/pesan
  commit yang mengandung `| npm test` tidak lagi terpotong jadi
  segmen dan memicu nudge keliru (teramati live pada command commit
  rilis v0.12.3 itu sendiri). Deteksi sesudah `&&`/`;` dan segmen
  pertama tetap tertangkap; cakupan baca-file tidak berubah.
- Test: asersi baru pada test unit yang ada (prosa ber-`|` bersih;
  `echo done; go test ./...` tetap tertangkap).

Suite: tests 88, suites 24, pass 88, fail 0 (duration_ms
7727.235623 lokal, log suite penuh); typecheck bersih.

### v0.12.5 — nudge abaikan badan heredoc & isi kutip (2026-12-29)

- `disciplineNudge` kini memindai command setelah badan heredoc
  dibuang dan isi kutip tunggal/ganda diganti placeholder: pola
  suite/read yang muncul harfiah di dalam teks dokumentasi, pesan
  commit, atau heredoc bukan invocation dan tidak lagi memicu
  false-positive (sisa kasus v0.12.4, teramati live saat menulis
  entri docs rilis itu sendiri). Invocation asli tidak terpengaruh:
  `sed -n '<rentang>p'` tetap tertandai lewat cabang `-n`-nya.
- Test: dua asersi baru (heredoc berisi `go test ./...` bersih;
  `echo 'npm test itu berat'` bersih).

Suite: tests 88, suites 24, pass 88, fail 0 (duration_ms
8379.423799 lokal, log suite penuh); typecheck bersih.

### v0.12.6 — nudge diperluas + penjaga loop command (2026-12-29)

- Pola `disciplineNudge` diperluas (prioritas: baca-file → suite
  penuh → gh mentah → tmux mentah → grep -r → rantai/cd):
  `gh run|release …` diarahkan ke deployer_ci_*/github_release;
  `tmux capture-pane|send-keys|new-session` ke builder_tui_*;
  `grep|rg … -r` ke tool grep/glob; rantai `&&`/`;` atau awalan
  `cd` ke satu-perintah-per-panggilan + workdir. Pipe output
  (`cmd | head`) bukan rantai dan tidak ditandai.
- Penjaga loop baru `RepeatCommandGuard`: command identik per
  sesi dinudge tepat pada pengulangan ke-3 lalu diam (map dibatasi
  5000 entri, dibersihkan bila lewat). Terpasang di kedua jalur
  hook; hitungan selalu dicatat walau nudge spesifik lain menang.
- Test baru (3): pola perluasan + guard unit (tepat ke-3), integrasi
  plugin loop (ketiga dinudge, pertama-kedua tidak); kasus sah lama
  `grep -rn … | head` kini memang tertandai sehingga fixture
  diganti grep non-rekursif.

Suite: tests 91, suites 24, pass 91, fail 0 (duration_ms
13442.615828 lokal, log suite penuh detached); typecheck bersih.

### v0.12.7 — klasifikasi v test + nudge suite V (2026-12-30)

- `classifySegment` mengenal `v test` → kind baru `v-test` dengan
  kompresor khusus meniru pola go/cargo: baris modul `ok`
  diringkas ke header, baris FAIL/error dan ringkasan akhir
  dipertahankan. `v build|vet|check` masuk kind `build` yang ada.
  Echo berisi frasa "v test" dalam kutip tetap generic.
- Nudge disiplin kini juga menandai `v test` polos (tanpa path
  target) sebagai suite penuh lokal; `v test <path>` terarah
  tidak ditandai.

Suite: tests 94, suites 25, pass 94, fail 0 (duration_ms
8857.805049 lokal, log suite penuh detached); typecheck bersih.

### v0.13.0 — nudge disesuaikan (directory/detached/per-workdir) + docs auto-generate (2026-12-31)

- Nudge `gh` kini menyebut parameter `directory` deployer untuk
  repo lain dari root sesi (deployer v0.20.2 menerima directory
  target; tanpa hint itu saran nudge tidak bisa diikuti dari
  sesi workspace multi-repo).
- Nudge suite penuh tidak lagi menyambar suite yang outputnya
  dialihkan ke file `.log` — pola detached yang disahkan AGENTS
  repo untuk angka `docs/hasil-test.md`. Redirect stderr saja
  atau ke non-`.log` tetap dinudge; badan heredoc/kutip tetap
  tidak pernah memicu (tes false-positive lama hijau).
- RepeatCommandGuard kini per sesi **dan workdir**
  (`repeatKeyFor(sid, command, workdir)`; V2 dari
  `event.input.workdir`, V1 best-effort dari args): gerbang sah
  seperti `npm run typecheck` yang diulang lintas repo bukan
  lagi terhitung loop.
- `docs/tools.md` digenerate otomatis dari skema terdaftar
  (`scripts/generate-docs.mjs`, pola builder v0.36.0):
  `npm run docs:gen` menulis, `npm run docs:check` + langkah CI
  + tes penjaga gagal bila drift. Siklus drift terbukti lokal
  (file dirusak → check exit 1 → regen → hijau).
- Test baru (2 di plugin.test: guard per-workdir, drift docs;
  asersi detached+directory di filters.test).

Suite: tests 96, suites 25, pass 96, fail 0 (duration_ms
12321.608016 lokal, log suite penuh detached); typecheck bersih.
