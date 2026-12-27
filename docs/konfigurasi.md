# Konfigurasi & Instalasi OTF

## Prasyarat

- OpenCode sudah terpasang dan bisa dijalankan (`opencode --version`)
- `git` terpasang (untuk Cara 1 & 2)
- Koneksi internet saat instalasi pertama

Tidak perlu Node/npm untuk pemakaian normal — plugin berjalan di runtime
OpenCode dan modul `@opencode/plugin`-nya disediakan OpenCode. Node ≥22
hanya dibutuhkan kalau kamu mau menjalankan test/typecheck dari source code.

OTF adalah plugin server OpenCode. Ada **tiga cara** memasang — pilih **satu**
saja. Jangan dicampur: plugin yang sama terdaftar dua kali membuat hook-nya
berjalan dobel.

## Cara 1 — Installer satu perintah (disarankan)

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

## Cara 2 — Clone manual + daftarkan di config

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

## Cara 3 — Taruh di direktori plugins (tanpa installer, tanpa config)

Hasil akhirnya sama dengan Cara 1, dikerjakan manual:

```bash
git clone https://github.com/MinatoAka/otf.git ~/.config/opencode/plugins/otf
```

Direktori `~/.config/opencode/plugins/<nama>/` yang berisi `package.json`
beserta `exports`-nya otomatis ditemukan OpenCode. Jangan sekalian
mendaftarkan path yang sama lewat Cara 2.

## Verifikasi instalasi

```bash
opencode plugin list
```

Harus muncul baris seperti ini (kolom SOURCE menyesuaikan lokasimu):

```text
ID   VERSION  SOURCE
otf  local    /home/kamu/.config/opencode/plugins/otf
```

Tanda paling cepat dari dalam TUI: footer prompt menampilkan penanda
`otf • safe` (lihat [Penanda di TUI](panduan-penggunaan.md#penanda-di-tui)).
Lalu di sesi OpenCode, minta model menjalankan `seq 1 300`. Output yang
sampai ke model akan terpotong head+tail dan diakhiri penanda
`[otf] hemat ...%` — itu tanda OTF bekerja.

Catatan: OTF hanya memproses output tool `shell` dari model. Perintah manual
`!seq 1 300` yang diketik sendiri di TUI **tidak** kena kompresi (jalur itu
memakai domain shell terpisah) — itu perilaku normal, bukan tanda gagal pasang.

## Update

- Cara 1: jalankan lagi perintah `curl ... | sh` — installer akan
  fast-forward pull ke versi terbaru.
- Cara 2 & 3: `git -C <folder-otf> pull --ff-only`, lalu `/reload` atau
  buka sesi baru.

## Uninstall / mematikan sementara

- **Cara 1:** `curl -fsSL https://raw.githubusercontent.com/MinatoAka/otf/main/install.sh | sh -s -- --uninstall`
  (menghapus folder instalasi; lalu `/reload` atau restart OpenCode)
- **Cara 2:** hapus entri `otf` dari array `plugins` di config — folder
  clone boleh dibiarkan atau dihapus manual.
- **Cara 3:** hapus folder `otf` dari direktori plugins.
- **Semua cara, tanpa uninstall:** tambahkan `"-otf"` ke array `plugins`
  di config yang lebih spesifik (mis. config proyek) untuk menonaktifkan OTF
  di sana saja.

Variabel installer yang tersedia:
`OTF_DIR` (tujuan), `OTF_REF` (branch/tag, default `main`), `OTF_REPO_URL`.

## Opsi

Semua opsi opsional; default ditunjukkan di bawah.

| Opsi | Default | Keterangan |
|---|---|---|
| `enabled` | `true` | `false` = plugin tidak mendaftar hook sama sekali. |
| `mode` | `"safe"` | `"aggressive"` = output gagal dipotong di ambang normal `maxLines` (baris error tetap diselamatkan). Detail: [Panduan Penggunaan](panduan-penggunaan.md#mode-safe-vs-aggressive). |
| `stripAnsi` | `true` | Buang escape sequence ANSI dari output. |
| `stats` | `true` | Tambahkan footer `[otf] hemat ...%`. |
| `minLines` | `25` | Output dengan baris kurang dari ini (dan byte kurang dari `minBytes`) diteruskan apa adanya. |
| `minBytes` | `1200` | Lihat `minLines`. |
| `maxLines` | `120` | Batas baris hasil kompresi generik. |
| `headLines` | `60` | Baris awal yang dipertahankan saat pemotongan head+tail. |
| `tailLines` | `40` | Baris akhir yang dipertahankan. |
| `tools` | `["shell", "bash"]` | Nama tool yang diproses. Tambahkan `"grep"`/`"glob"` untuk ikut meringkas output kedua tool itu per file/direktori (opt-in; `read` sengaja tidak ada di daftar ini karena outputnya dipakai untuk menyusun edit). |
| `usage` | `false` | `true` mendaftarkan tool gated `otf_usage`: laporan token/cost tercatat per sesi dari `opencode.db` read-only (agregat server + per model + cache-hit). Default mati agar skema sesi biasa nol beban tambahan. |
