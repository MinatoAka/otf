import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as crypto from "node:crypto"

// Simpan output penuh hasil kompresi agar bisa ditarik ulang per
// jendela baris secara eksplisit (otf_fetch) — TANPA pernah mendorong
// isinya ke konteks secara otomatis. File disimpan sebagai teks biasa
// di bawah tool-output/opencode (direktori yang sama yang dipakai core
// untuk output besar sejak v2.6.4), satu file per kompresi bernama
// `<id>.txt` di subfolder per sesi. Prune: maks. 100 file per sesi,
// umur 30 hari — pola yang sama dengan bucket statistik.

const MAX_FILES_PER_SESSION = 100
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_STORE_BYTES = 8 * 1024 * 1024
const MAX_FETCH_LINES = 200
const MAX_FETCH_CHARS = 16_000
const MAX_SEARCH_MATCHES = 20
const MAX_SEARCH_BYTES = 8 * 1024 * 1024
const MAX_SNIPPET_CHARS = 300

export interface StoredOutputInfo {
  id: string
  file: string
  bytes: number
  lines: number
  truncated: boolean
}

export interface FetchWindow {
  id: string
  fromLine: number
  toLine: number
  totalLines: number
  truncated: boolean
  text: string
}

export function otfToolOutputDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim()
  const base = xdg ? path.join(xdg, "opencode") : path.join(os.homedir(), ".local", "share", "opencode")
  return path.join(base, "tool-output", "otf")
}

function safeSegment(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80)
  return clean || "_default"
}

function listSessionFiles(sessionDir: string): Array<{ abs: string; mtimeMs: number; size: number }> {
  let names: string[] = []
  try {
    names = fs.readdirSync(sessionDir)
  } catch {
    return []
  }
  const out: Array<{ abs: string; mtimeMs: number; size: number }> = []
  for (const name of names) {
    if (!name.endsWith(".txt")) continue
    const abs = path.join(sessionDir, name)
    try {
      const st = fs.statSync(abs)
      if (st.isFile()) out.push({ abs, mtimeMs: st.mtimeMs, size: st.size })
    } catch {}
  }
  return out
}

function pruneSessionDir(sessionDir: string): void {
  try {
    const files = listSessionFiles(sessionDir).sort((a, b) => b.mtimeMs - a.mtimeMs)
    const cutoff = Date.now() - MAX_AGE_MS
    files.forEach((f, i) => {
      if (i >= MAX_FILES_PER_SESSION || f.mtimeMs < cutoff) {
        try {
          fs.unlinkSync(f.abs)
        } catch {}
      }
    })
  } catch {}
}

export function storeFullOutput(sessionID: string, text: string): StoredOutputInfo | undefined {
  if (text.length > MAX_STORE_BYTES) return undefined
  const sid = safeSegment(sessionID || "__default__")
  const dir = path.join(otfToolOutputDir(), sid)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    return undefined
  }
  const stamp = Date.now().toString(36)
  const rand = crypto.randomBytes(4).toString("hex")
  const id = `${stamp}-${rand}`
  const abs = path.join(dir, `${id}.txt`)
  try {
    fs.writeFileSync(abs, text, "utf8")
  } catch {
    return undefined
  }
  pruneSessionDir(dir)
  const truncated = text.length > MAX_STORE_BYTES
  const lines = text.split("\n").length
  return { id, file: abs, bytes: Buffer.byteLength(text, "utf8"), lines, truncated }
}

export function fetchWindow(sessionID: string, id: string, fromLine: number, count: number): FetchWindow | { error: string } {
  const sid = safeSegment(sessionID || "__default__")
  const safeId = safeSegment(id)
  if (!id || id !== safeId) return { error: `id tidak valid: ${id}` }
  const abs = path.join(otfToolOutputDir(), sid, `${safeId}.txt`)
  let text: string
  try {
    text = fs.readFileSync(abs, "utf8")
  } catch {
    return { error: `output tersimpan tidak ditemukan untuk sesi ini: ${id}` }
  }
  const all = text.split("\n")
  const totalLines = all.length
  const start = Math.max(1, Math.min(Math.floor(fromLine) || 1, totalLines))
  const want = Math.max(1, Math.min(Math.floor(count) || 50, MAX_FETCH_LINES))
  let end = Math.min(totalLines, start + want - 1)
  let slice = all.slice(start - 1, end).join("\n")
  let truncated = end < totalLines
  if (slice.length > MAX_FETCH_CHARS) {
    slice = slice.slice(0, MAX_FETCH_CHARS)
    truncated = true
  }
  return {
    id: safeId,
    fromLine: start,
    toLine: end,
    totalLines,
    truncated,
    text: slice,
  }
}

export interface SearchMatch {
  id: string
  line: number
  text: string
}

export interface SearchStored {
  matches: SearchMatch[]
  scannedFiles: number
  truncated: boolean
}

// Pencarian keyword (substring, case-insensitive) atas output penuh
// tersimpan sesi ini — padanan lokal `search_context`: yang kembali
// hanya id ref + nomor baris + cuplikan pendek per match, bukan isi
// file. Terbatas: 100 file terbaru, anggaran baca 8 MB per pencarian,
// maks MAX_SEARCH_MATCHES match; `truncated` jujur bila berhenti
// karena batas, bukan karena pencarian selesai.
export function searchStoredOutputs(sessionID: string, query: string, limit = 10): SearchStored {
  const want = Math.max(1, Math.min(Math.floor(limit) || 10, MAX_SEARCH_MATCHES))
  const needle = query.trim().toLowerCase()
  const out: SearchStored = { matches: [], scannedFiles: 0, truncated: false }
  if (!needle) return out
  const sid = safeSegment(sessionID || "__default__")
  const dir = path.join(otfToolOutputDir(), sid)
  const files = listSessionFiles(dir).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES_PER_SESSION)
  let bytesRead = 0
  for (const f of files) {
    if (out.matches.length >= want || bytesRead + f.size > MAX_SEARCH_BYTES) {
      out.truncated = true
      break
    }
    let text: string
    try {
      text = fs.readFileSync(f.abs, "utf8")
    } catch {
      continue
    }
    out.scannedFiles++
    bytesRead += f.size
    const id = path.basename(f.abs, ".txt")
    const lines = text.split("\n")
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i].toLowerCase().indexOf(needle)
      if (at < 0) continue
      const start = Math.max(0, Math.min(at - 100, lines[i].length - MAX_SNIPPET_CHARS))
      out.matches.push({ id, line: i + 1, text: lines[i].slice(start, start + MAX_SNIPPET_CHARS).trim() })
      if (out.matches.length >= want) {
        out.truncated = true
        return out
      }
    }
  }
  return out
}

export function listStoredOutputs(sessionID: string, limit = 20): Array<{ id: string; bytes: number; lines: number; mtime: string }> {
  const sid = safeSegment(sessionID || "__default__")
  const dir = path.join(otfToolOutputDir(), sid)
  const files = listSessionFiles(dir).sort((a, b) => b.mtimeMs - a.mtimeMs)
  return files.slice(0, Math.max(1, Math.min(100, Math.floor(limit) || 20))).map((f) => {
    let lines = 0
    try {
      lines = fs.readFileSync(f.abs, "utf8").split("\n").length
    } catch {}
    return {
      id: path.basename(f.abs, ".txt"),
      bytes: f.size,
      lines,
      mtime: new Date(f.mtimeMs).toISOString(),
    }
  })
}

export function pruneAllStoredOutputs(): { files: number; bytes: number } {
  const root = otfToolOutputDir()
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(root, e.name))
  } catch {
    return { files: 0, bytes: 0 }
  }
  let files = 0
  let bytes = 0
  for (const dir of dirs) {
    const before = listSessionFiles(dir)
    pruneSessionDir(dir)
    const after = listSessionFiles(dir)
    files += before.length - after.length
    bytes += before.reduce((s, f) => s + f.size, 0) - after.reduce((s, f) => s + f.size, 0)
  }
  return { files, bytes }
}
