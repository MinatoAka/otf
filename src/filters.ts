// OTF (OpenCode Token Filter) — filter kompresi output shell untuk konteks LLM, mode aman.
// Prinsip mode "safe": baris error tidak pernah dibuang. Yang dipadatkan hanya
// baris sukses/progress berulang, konteks diff yang tidak berubah, dan daftar
// panjang yang diringkas jadi hitungan + contoh. Output kecil tidak diubah.

export type OtfMode = "safe" | "aggressive"

export interface RawOptions {
  enabled?: unknown
  mode?: unknown
  stripAnsi?: unknown
  stats?: unknown
  minLines?: unknown
  minBytes?: unknown
  maxLines?: unknown
  headLines?: unknown
  tailLines?: unknown
  tools?: unknown
  keepFullOutput?: unknown
}

export interface ResolvedOptions {
  enabled: boolean
  mode: OtfMode
  stripAnsi: boolean
  stats: boolean
  minLines: number
  minBytes: number
  maxLines: number
  headLines: number
  tailLines: number
  tools: string[]
  /** Simpan output penuh hasil kompresi ke file lokal + cantumkan pointer `otf-ref:` di footer. Default true; set false untuk perilaku lama tanpa pointer. */
  keepFullOutput: boolean
}

export interface CompressResult {
  output: string
  changed: boolean
  reason: string
  beforeChars: number
  afterChars: number
  beforeLines: number
  afterLines: number
  savedPercent: number
  beforeTokens: number
  afterTokens: number
}

/**
 * Estimasi token kasar: karakter CJK ~1 token/code point, sisanya ~3 char/token.
 * Divisor 3 (bukan 4) terkalibrasi dari DB sesi nyata: konten campuran
 * kode/JSON/log (input utama estimator ini) terukur 3.0-3.5 char/token
 * lintas model; prosa polos ~3.8 tetap dalam toleransi estimasi.
 * Dihitung per code point (bukan per unit UTF-16) supaya pasangan surrogate
 * — emoji dan CJK Ekstensi-B di luar BMP, yang `length`-nya 2 tapi isinya
 * satu karakter — tidak kelebihan/kekurangan hitung.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let points = 0
  for (const ch of text) {
    points++
    const cp = ch.codePointAt(0) ?? 0
    // BMP CJK seperti sebelumnya, plus semua code point di luar BMP
    // (CJK Ext-B dst. serta emoji) yang cukup 1 token per code point.
    if (
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      cp > 0xffff
    ) {
      cjk++
    }
  }
  return Math.max(1, cjk + Math.ceil((points - cjk) / 3))
}

/** Fingerprint isi output untuk dedupe lintas panggilan dalam satu sesi. */
export function outputFingerprint(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  // padding + pemisah antar-hash: tanpa itu batas dua hash menyatu
  // ("ab"+"c" vs "a"+"bc") dan fingerprint tidak lagi injektif per pasangannya.
  return `${text.length}:${h1.toString(16).padStart(8, "0")}:${h2.toString(16).padStart(8, "0")}`
}

export function dedupeMarker(command: string, beforeChars: number, beforeLines: number, fingerprint: string): string {
  return `[otf] output identik dengan panggilan ${command ? `"${command}" ` : ""}sebelumnya dalam sesi ini (${beforeLines} baris, ${beforeChars} char, sidik ${fingerprint}) — tidak dikirim ulang. Jalankan perintahnya lagi bila konteks sebelumnya sudah terpotong/ter-compact.`
}

/** Ambang dedupe sesi; `enabled: false` mematikan dedupe sepenuhnya (fail-open). */
export interface SessionDedupeThresholds {
  minBytes: number
  minLines: number
  enabled?: boolean
}

/** Cache dedupe per sesi: sessionID -> (fingerprint -> perintah asal). */
export type SessionDedupeCache = Map<string, Map<string, { command: string }>>

/**
 * Helper dedupe sesi bersama untuk jalur V2 dan V1 (OTF-10).
 *
 * Tiga aturan penting:
 * - Kunci per `sessionID`: output sesi anak tidak boleh tertelan sebagai
 *   duplikat sesi induk hanya karena isinya sama (OTF-1).
 * - Entry yang kena hit langsung dievict (one-shot): penekanan hanya
 *   berlaku sekali, jadi menjalankan perintah yang sama secara sadar
 *   sesudahnya mendapat output penuh lagi — bukan penanda yang sama
 *   selamanya (OTF-1). Dulu entry malah dipromosikan, sehingga re-run
 *   untuk memulihkan konteks pasti kena lagi.
 * - `enabled: false` = fail-open: hasil kompresi biasa dikembalikan
 *   apa adanya. Dipakai saat cache tidak bisa dibersihkan dengan aman
 *   (hook compaction gagal terdaftar di V2, atau tidak ada di V1) (OTF-2).
 */
export function applySessionDedupe(
  cache: SessionDedupeCache,
  sessionID: string,
  command: string,
  text: string,
  res: CompressResult,
  thresholds: SessionDedupeThresholds,
): CompressResult {
  if (thresholds.enabled === false) return res
  const candidate = text.length >= thresholds.minBytes || text.split("\n").length >= thresholds.minLines
  if (!candidate) return res

  const key = sessionID || ""
  let perSession = cache.get(key)
  if (!perSession) {
    perSession = new Map()
    cache.set(key, perSession)
  }
  const fp = outputFingerprint(text)
  const prev = perSession.get(fp)
  if (prev) {
    // one-shot: evict, jangan promosikan / jangan masukkan lagi.
    perSession.delete(fp)
    const marker = dedupeMarker(prev.command, text.length, text.split("\n").length, fp)
    return {
      output: marker,
      changed: true,
      reason: "session-dedupe",
      beforeChars: text.length,
      afterChars: marker.length,
      beforeLines: text.split("\n").length,
      afterLines: 1,
      savedPercent: text.length ? Math.max(0, Math.round(((text.length - marker.length) / text.length) * 100)) : 0,
      beforeTokens: estimateTokens(text),
      afterTokens: estimateTokens(marker),
    }
  }
  perSession.set(fp, { command })
  if (perSession.size > 50) {
    const oldest = perSession.keys().next().value
    if (oldest) perSession.delete(oldest)
  }
  return res
}

const num = (v: unknown, fallback: number, min: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback
  return Math.max(min, n)
}

/**
 * Tool yang TIDAK PERNAH dikompresi walau masuk daftar `tools` secara tidak
 * sengaja: `read` (isi file harus utuh untuk edit berikutnya), `edit`/`write`
 * (output kecil, hasil operasi), `question`/`skill` (prompt terstruktur).
 * Pengaman terakhir sebelum kompresi jalan.
 */
export const HARD_BLOCKED_TOOLS = new Set(["read", "edit", "write", "question", "skill"])

/**
 * Pencocokan nama tool terhadap daftar pola config. Pola polos = cocok
 * persis; pola berawalan `*` di akhir = prefix (mis. `builder_*`).
 * Tool yang terblokir keras tidak pernah cocok, apa pun polanya.
 */
export function matchTool(tool: string, patterns: string[]): boolean {
  if (!tool || HARD_BLOCKED_TOOLS.has(tool)) return false
  for (const p of patterns) {
    if (p.endsWith("*")) {
      if (tool.startsWith(p.slice(0, -1))) return true
    } else if (tool === p) {
      return true
    }
  }
  return false
}

/**
 * Tool "soft": outputnya terstruktur dan isinya adalah tujuan panggilan
 * (hasil plugin lain, halaman web). Untuk tool ini hanya minify JSON,
 * pembersihan ANSI/CR, dedupe baris, dan pemotongan baris raksasa yang
 * diterapkan — TANPA pemotongan head+tail yang membuang isi tengah.
 */
export function isSoftTool(tool: string): boolean {
  return (
    tool === "webfetch" ||
    tool === "websearch" ||
    tool.startsWith("builder_") ||
    tool.startsWith("reviewer_") ||
    tool.startsWith("deployer_") ||
    tool.startsWith("memory_") ||
    tool.startsWith("writer_")
  )
}

/** Opsi untuk jalur soft: ambang potong dinaikkan raksasa supaya isi tidak terbuang. */
export function softOptions(rawOptions?: Record<string, unknown> | null): Record<string, unknown> {
  return { ...(rawOptions ?? {}), maxLines: 100000, headLines: 100000, tailLines: 100000 }
}

export function resolveOptions(input?: Record<string, unknown> | null): ResolvedOptions {
  const o = (input ?? {}) as RawOptions
  const tools = Array.isArray(o.tools)
    ? o.tools.filter((t): t is string => typeof t === "string" && t.length > 0)
    : []
  return {
    enabled: o.enabled !== false,
    mode: o.mode === "aggressive" ? "aggressive" : "safe",
    stripAnsi: o.stripAnsi !== false,
    stats: o.stats !== false,
    minLines: num(o.minLines, 25, 1),
    minBytes: num(o.minBytes, 1200, 0),
    maxLines: num(o.maxLines, 120, 10),
    headLines: num(o.headLines, 60, 1),
    tailLines: num(o.tailLines, 40, 1),
    tools: tools.length > 0 ? tools : ["shell", "bash"],
    keepFullOutput: o.keepFullOutput !== false,
  }
}

/** Ambil string command dari input tool apa pun bentuknya (V1 `args`, V2 `input`). */
export function extractCommand(input: unknown): string {
  if (typeof input === "string") return input
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>
    for (const key of ["command", "cmd", "script"]) {
      if (typeof rec[key] === "string") return rec[key] as string
    }
  }
  return ""
}

// Nudge disiplin tool (advisory — tidak pernah memblokir atau mengubah
// command): pola shell yang punya padanan tool khusus, supaya model
// diarahkan ke jalur terstruktur tepat setelah mengambil jalan pintas.
// Dua keluarga pola, sengaja sempit:
//  - baca file via shell: segmen pertama `cat|head|tail <file>` (tanpa
//    redirect tulis, heredoc, atau -f/--follow yang memang tak tergantikan
//    read) atau `sed` cetak-rentang tanpa -i;
//  - suite penuh lokal: segmen mana pun `go test ./...` (tanpa -run),
//    `npm|pnpm|yarn|bun test`, `pytest`/`cargo test` polos tanpa target.
//    Pengecualian: suite yang outputnya dialihkan ke file `.log`
//    (pola detached yang disahkan AGENTS repo untuk angka
//    docs/hasil-test) tidak ditandai.
// Bentuk terarah (path/filter/nama test eksplisit) tidak ditandai.
// Buang badan heredoc dan isi kutip sebelum pemindaian pola: teks
// dokumentasi/pesan commit yang memuat pola suite secara harfiah
// (mis. menulis tentang `go test ./...` di dalam heredoc) bukan
// invocation command dan tidak boleh memicu nudge.
function stripForScan(c: string): string {
  const lines = c.split("\n")
  const out: string[] = []
  let delim: string | null = null
  for (const line of lines) {
    if (delim) {
      if (line.trim() === delim) delim = null
      continue
    }
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    if (m) delim = m[1]
    out.push(line)
  }
  return out.join("\n").replace(/'[^'\n]*'|"[^"\n]*"/g, "''")
}

export function disciplineNudge(command: string): string | null {
  const c = stripForScan(command.trim())
  if (!c) return null
  const segments = c.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean)
  // Scan suite hanya memecah pada && dan ; — memecah pada | membuat
  // prosa di dalam kutip/heredoc (mis. pesan commit berisi "| npm test")
  // ikut terpotong jadi segmen dan memicu false-positive.
  const suiteSegments = c.split(/&&|;/).map((s) => s.trim()).filter(Boolean)
  const first = segments[0] ?? ""
  const follows = /(^|\s)(-\S*f\S*|--follow)\b/.test(first) && /\b(tail|head)\b/.test(first)
  const shellReadFile =
    /^(cat|head|tail)\s+(?:-\S+\s+)*[^\s-]/.test(first) &&
    !first.includes(">") &&
    !first.includes("<<") &&
    !follows
  const sedPrint =
    /^sed\s/.test(first) &&
    !/(^|\s)-i(\s|$)/.test(first) &&
    !first.includes(">") &&
    (/(^|\s)-n\b/.test(first) || /['"][^'"]*\bp['"]/.test(first) || /(^|\s)-print\b/.test(first))
  if (shellReadFile || sedPrint) {
    return "△ disiplin: baca file pakai tool read, bukan cat/sed — outputnya terkompresi & konsisten"
  }
  const isFullSuite = (seg: string): boolean => {
    if (/^go\s+test\b/.test(seg)) return seg.includes("...") && !/(^|\s)-run\b/.test(seg)
    if (/^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/.test(seg)) return true
    if (/^v\s+(?:-\S+\s+)*test\b/.test(seg)) {
      const rest = seg.replace(/^v\s+(?:-\S+\s+)*test\b/, "").trim().split(/\s+/).filter(Boolean)
      return !rest.some((t) => !t.startsWith("-"))
    }
    if (/^pytest\b/.test(seg)) {
      const rest = seg.slice("pytest".length).trim().split(/\s+/).filter(Boolean)
      return !rest.some((t) => !t.startsWith("-"))
    }
    if (/^cargo\s+test\b/.test(seg)) {
      const rest = seg.replace(/^cargo\s+test\b/, "").trim().split(/\s+/).filter(Boolean)
      return !rest.some((t) => t !== "--" && !t.startsWith("-"))
    }
    return false
  }
  if (suiteSegments.some(isFullSuite)) {
    // Detached ke file .log: output dijauhkan dari konteks secara
    // sadar (angka hasil-test / tahan restart) — bukan suite mentah
    // yang dibaca langsung. `2>&1` saja tidak termasuk.
    if (/(?:^|\s)>{1,2}\s*[^\s|&;]+\.log\b/.test(c)) return null
    return "△ disiplin: suite penuh lokal itu berat — pakai builder_test_cmd (ringkasan terstruktur) atau CI; lokal cukup test terarah"
  }
  if (/^gh\s+(run|release)\s/.test(first)) {
    return "△ disiplin: status & release GitHub lewat deployer_ci_status/ci_wait dan deployer_github_release, bukan gh mentah (untuk repo lain dari root sesi, pakai parameter directory)"
  }
  if (/^tmux\s+(capture-pane|send-keys|new-session)\b/.test(first)) {
    return "△ disiplin: sesi TUI lewat builder_tui_capture/keys/studio, bukan tmux mentah"
  }
  if (/^(grep|rg)\s/.test(first) && /\s-[a-z]*r/.test(first)) {
    return "△ disiplin: cari isi file pakai tool grep/glob, bukan grep -r di shell"
  }
  const chainSegments = c.split(/&&|;/).map((s) => s.trim()).filter(Boolean)
  if (/^cd\s/.test(first) || chainSegments.length > 1) {
    return "△ disiplin: satu perintah per panggilan shell — pisahkan panggilan dan pakai parameter workdir, bukan cd && … && …"
  }
  return null
}

/**
 * Penjaga loop command: mencatat command identik per sesi dan
 * memicu nudge tepat pada pengulangan ke-3 (setelah itu diam —
 * penanda dedupe output yang ada yang bekerja). Bounded: map
 * dibersihkan bila melewati cap agar tidak tumbuh tanpa batas.
 */
export class RepeatCommandGuard {
  private counts = new Map<string, number>()
  private readonly cap: number
  constructor(cap = 5000) {
    this.cap = cap
  }
  note(key: string): string | null {
    if (this.counts.size > this.cap) this.counts.clear()
    const n = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, n)
    return n === 3 ? "△ disiplin: perintah yang sama diulang 3× — indikasi loop manual; pakai tool terstruktur (builder_test_cmd/builder_bench_cmd) atau ubah pendekatan" : null
  }
}
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "")
}

/** Progress bar memakai \r untuk menimpa baris; ambil segmen terakhirnya saja. */
function normalizeCR(text: string): string {
  if (!text.includes("\r")) return text
  return text
    .split("\n")
    .map((line) => (line.includes("\r") ? line.split("\r").pop() ?? line : line))
    .join("\n")
}

export function isErrorLine(line: string): boolean {
  return (
    /\bFAIL\b|--- FAIL|panic:|^error:|error TS\d+|Traceback \(most recent call last\)|AssertionError|npm ERR!|BUILD FAILED|test result: FAILED|✗|✘|fatal:/i.test(
      line,
    ) ||
    /\b(?:failed|failure)\b/i.test(line) ||
    /exit code[:\s]*[1-9]\d*/i.test(line) ||
    /:\s*error:/i.test(line)
  )
}

function splitLines(text: string): string[] {
  return text.split("\n")
}

function joinLines(lines: string[]): string {
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()
}

interface SpecificResult {
  lines: string[]
  reason: string
}

// ---------------------------------------------------------------------------
// go test
// ---------------------------------------------------------------------------

function compressGoTest(lines: string[]): SpecificResult | null {
  let okCount = 0
  let passCount = 0
  let skipCount = 0
  let failTest = 0
  let failPkg = 0
  let noTestFiles = 0
  let totalTime = 0
  const okPkgs: string[] = []
  const kept: string[] = []

  for (const line of lines) {
    const t = line.trim()
    const cached = t.match(/^ok\s+(\S+)\s+\(cached\)(?:\s+coverage:.*)?$/)
    const ok = cached ?? t.match(/^ok\s+(\S+)(?:\s+([\d.]+)s)?(?:\s+coverage:.*)?\s*$/)
    if (ok && (/^ok\s/.test(t) || cached)) {
      okCount++
      okPkgs.push(ok[1])
      if (ok[2]) totalTime += Number.parseFloat(ok[2]) || 0
      continue
    }
    if (/^\?\s+\S+\s+\[no test files\]$/.test(t) || /^\[no test files\]$/.test(t)) {
      noTestFiles++
      continue
    }
    if (/^--- PASS:/.test(t)) {
      passCount++
      continue
    }
    if (/^--- SKIP:/.test(t)) {
      skipCount++
      continue
    }
    if (/^--- FAIL:/.test(t)) {
      failTest++
      kept.push(line)
      continue
    }
    if (/^=== (RUN|PAUSE|CONT)\b/.test(t)) continue
    if (t === "PASS") continue
    if (/^FAIL(\s|$)/.test(t)) {
      if (failTest === 0 && kept.length === 0) failPkg++
      kept.push(line)
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }

  const dropped = okCount + passCount + skipCount + noTestFiles
  if (dropped === 0) return null

  const failed = failTest > 0 || failPkg > 0 || kept.some((l) => isErrorLine(l))
  const parts = [
    failed ? `${okCount} paket ok, ${failTest} test gagal` : `${okCount} paket ok`,
  ]
  if (passCount > 0) parts.push(`${passCount} test pass`)
  if (skipCount > 0) parts.push(`${skipCount} skip`)
  if (noTestFiles > 0) parts.push(`${noTestFiles} tanpa test`)
  if (totalTime > 0) parts.push(`total ${totalTime.toFixed(2)}s`)
  const header = `${failed ? "✗ go test gagal" : "✓ go test lulus"} — ${parts.join(", ")}`

  const out = [header]
  if (failed && okPkgs.length > 0 && okPkgs.length <= 15) out.push(`paket ok: ${okPkgs.join(", ")}`)
  out.push(...kept)
  return { lines: out, reason: "go-test" }
}

// ---------------------------------------------------------------------------
// v test
// ---------------------------------------------------------------------------

function compressVTest(lines: string[]): SpecificResult | null {
  let okCount = 0
  let droppedHeaders = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (/^ok\s+\S+/.test(t) && !/FAIL|error/i.test(t)) {
      okCount++
      continue
    }
    if (/^----.*----$/.test(t) || /^Testing\.\.\./.test(t)) {
      droppedHeaders++
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }
  if (okCount === 0 && droppedHeaders === 0) return null
  const failed = kept.some((l) => /\bFAIL\b/.test(l) || isErrorLine(l))
  const header = `${failed ? "✗" : "✓"} v test — ${okCount} modul ok`
  return { lines: [header, ...kept], reason: "v-test" }
}

// ---------------------------------------------------------------------------
// cargo test / build
// ---------------------------------------------------------------------------

function compressCargoTest(lines: string[]): SpecificResult | null {
  let okCount = 0
  let skipCount = 0
  let droppedRunning = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (/^test\s+.*\.\.\.\s+ok$/.test(t)) {
      okCount++
      continue
    }
    if (/^test\s+.*\.\.\.\s+ignored$/.test(t)) {
      skipCount++
      continue
    }
    if (/^running \d+ tests?$/.test(t)) {
      droppedRunning++
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }
  if (okCount + skipCount + droppedRunning === 0) return null
  const results = kept.filter((l) => /test result:/.test(l))
  const failed = results.some((l) => l.includes("FAILED")) || kept.some((l) => isErrorLine(l))
  const header = `${failed ? "✗" : "✓"} cargo test — ${okCount} test ok${skipCount ? `, ${skipCount} ignored` : ""}`
  const rest = kept.filter((l) => !results.includes(l))
  return { lines: [header, ...results, ...rest], reason: "cargo-test" }
}

function compressCargoBench(lines: string[]): SpecificResult | null {
  let okCount = 0
  let droppedRunning = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (/^test\s+.*\.{3}\s+ok$/.test(t)) {
      okCount++
      continue
    }
    if (/^running\s+\d+\s+tests?$/.test(t)) {
      droppedRunning++
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }
  if (okCount + droppedRunning === 0) return null
  const header = `✓ cargo bench — ${okCount} benchmark ok`
  const results = kept.filter((l) => /test result:/.test(l) || /^bench\s+/i.test(l.trim()))
  const rest = kept.filter((l) => !results.includes(l))
  return { lines: [header, ...results, ...rest], reason: "cargo-bench" }
}

function compressRustDiagnostics(lines: string[]): SpecificResult | null {
  let diagnosticCount = 0
  let warningCount = 0
  let errorCount = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (/^(?:error(?:\[[A-Z0-9]+\])?|warning):\s*/.test(t)) {
      diagnosticCount++
      if (/^error/.test(t)) errorCount++
      if (/^warning/.test(t)) warningCount++
      kept.push(line)
      continue
    }
    if (/^\s*(?:--> |-->|= (?:note|help)|\||[0-9]+\s*\|)/.test(line)) {
      kept.push(line)
      continue
    }
    if (/^Diff in |^[-+]\s|^error:\s+could not format/.test(t)) {
      kept.push(line)
      continue
    }
  }
  if (diagnosticCount === 0 && kept.length === 0) return null
  const summary = [
    errorCount > 0 ? `${errorCount} error` : null,
    warningCount > 0 ? `${warningCount} warning` : null,
  ].filter(Boolean).join(", ")
  const header = summary ? `${errorCount > 0 ? "✗" : "✓"} rust diagnostic — ${summary}` : null
  return { lines: header ? [header, ...kept] : kept, reason: "rust-diagnostic" }
}

// ---------------------------------------------------------------------------
// GitHub Actions CI/CD output
// ---------------------------------------------------------------------------

const CI_PROGRESS_RE = /^\s*(Downloading|Installing|Fetching|Resolving|Linking|Extracting|Building|Compiling|Testing|Running|Analyzing|Packaging)\s+/i

function compressGitHubActions(lines: string[]): SpecificResult | null {
  let progressCount = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    // Annotations CI tetap dipertahankan (::error, ::warning, ::fatal, ::debug, ::info).
    if (/^::(?:error|warning|fatal|debug|info)::/.test(t)) {
      kept.push(line)
      continue
    }
    // Baris progress CI dibuang, error dan baris bermakna lainnya dipertahankan.
    if (CI_PROGRESS_RE.test(t)) {
      progressCount++
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }
  // Header ringkasan: sebut berapa baris progress yang disembunyikan.
  if (progressCount === 0) return null
  const header = `[otf] ${progressCount} baris progress CI disembunyikan`
  return { lines: [header, ...kept], reason: "github-actions" }
}

// ---------------------------------------------------------------------------
// runner JS/TS: jest, vitest, mocha, node:test (TAP)
// ---------------------------------------------------------------------------

function compressNodeTest(lines: string[]): SpecificResult | null {
  let passCount = 0
  const kept: string[] = []
  let sawPassLine = false
  for (const line of lines) {
    const t = line.trim()
    if (/^(✓|✔)\s+/.test(t) || /^PASS\s+\S+/.test(t) || /^ok\s+\d+\s+-/.test(t)) {
      passCount++
      sawPassLine = true
      continue
    }
    if (/^#\s+Subtest:/.test(t) && sawPassLine) continue
    if (t.length === 0) continue
    if (/^[-\\|/]\s*$/.test(t)) continue
    kept.push(line)
  }
  if (passCount === 0) return null
  const summary = kept.filter((l) => /(Test Suites:|Tests:|Snapshots:|# (pass|fail|tests)|Time:|Duration)/.test(l))
  const rest = kept.filter((l) => !summary.includes(l))
  const header = `[otf] ${passCount} baris test lulus disembunyikan`
  return { lines: [header, ...summary, ...rest], reason: "node-test" }
}

// ---------------------------------------------------------------------------
// pytest
// ---------------------------------------------------------------------------

function compressPytest(lines: string[]): SpecificResult | null {
  let passed = 0
  let skipped = 0
  let droppedHeader = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (/^(platform |rootdir:|configfile:|plugins:|collected \d+ item|=+ .*session starts.*=+$)/.test(t)) {
      droppedHeader++
      continue
    }
    if (/^={3,}.*={3,}$/.test(t) && !/\d+ (passed|failed|error)/.test(t)) continue
    if (/^[\.\sEFsSxX\[\]0-9%]+$/.test(t) && /[\.sSxX]/.test(t) && t.length >= 2) {
      passed += (t.match(/\./g) ?? []).length
      skipped += (t.match(/[sSxX]/g) ?? []).length
      continue
    }
    if (/\s+PASSED(\s+\[\s*\d+%\])?\s*$/.test(t)) {
      passed++
      continue
    }
    if (/\s+SKIPPED(\s+\[\s*\d+%\])?\s*$/.test(t)) {
      skipped++
      continue
    }
    if (/^\s*$/.test(t)) continue
    kept.push(line)
  }
  if (passed + skipped + droppedHeader === 0) return null
  const head = kept.filter((l) => /\d+ (passed|failed|errors?)/.test(l))
  const rest = kept.filter((l) => !head.includes(l))
  const header = `[otf] pytest: ${passed} passed, ${skipped} skipped disembunyikan`
  // baris ringkasan pytest biasanya "=" panjang; pertahankan apa adanya di rest/head
  return { lines: [header, ...head, ...rest], reason: "pytest" }
}

// ---------------------------------------------------------------------------
// git status (format panjang -> ringkasan per kategori)
// ---------------------------------------------------------------------------

function compressGitStatus(lines: string[]): SpecificResult | null {
  const isLong = lines.some((l) =>
    /^(On branch|Changes to be committed:|Changes not staged for commit:|Untracked files:|Your branch is)/.test(l),
  )
  if (!isLong) return null

  let branch = ""
  const staged: string[] = []
  const unstaged: string[] = []
  const untracked: string[] = []
  let section: "staged" | "unstaged" | "untracked" | "" = ""

  for (const raw of lines) {
    const l = raw
    const onBranch = l.match(/^On branch\s+(\S+)/) ?? l.match(/^##\s+(\S+)/)
    if (onBranch) {
      branch = onBranch[1].split("...")[0]
      continue
    }
    if (/^Changes to be committed:/.test(l)) {
      section = "staged"
      continue
    }
    if (/^Changes not staged for commit:/.test(l)) {
      section = "unstaged"
      continue
    }
    if (/^Untracked files:/.test(l)) {
      section = "untracked"
      continue
    }
    if (/^Your branch is /.test(l) || /^\(use /.test(l) || /^no changes added/i.test(l)) continue
    if (!section || l.trim() === "") {
      if (l.trim() === "") section = section // pertahankan section melewati baris kosong
      continue
    }
    const t = l.trim()
    if (t.startsWith("(hint:") || t.startsWith("(use ")) continue
    // format panjang: "  new file:   path" / "  modified:   path" ; untracked: path polos
    const entry = t.match(/^(?:new file|modified|deleted|renamed|copied|typechange):\s+(.*)$/)?.[1] ?? t
    if (section === "staged") staged.push(entry)
    else if (section === "unstaged") unstaged.push(entry)
    else untracked.push(entry)
  }

  const fmt = (name: string, arr: string[]): string[] => {
    if (arr.length === 0) return []
    const shown = arr.slice(0, 50)
    const more = arr.length > shown.length ? [`  … +${arr.length - shown.length} file lain`] : []
    return [`${name} (${arr.length}):`, ...shown.map((f) => `  ${f}`), ...more]
  }

  const out = [
    `git status${branch ? ` — branch ${branch}` : ""}`,
    ...fmt("staged", staged),
    ...fmt("unstaged", unstaged),
    ...fmt("untracked", untracked),
  ]
  if (out.length === 1) return null
  return { lines: out, reason: "git-status" }
}

// ---------------------------------------------------------------------------
// git log
// ---------------------------------------------------------------------------

function compressGitLog(lines: string[], command: string): SpecificResult | null {
  if (/\s-p(\s|$)|--patch|\s--stat\b/.test(command)) return null
  const hashLines = lines.filter((l) => /(?:^|\s)([0-9a-f]{7,40})\s+/.test(l.trim()))
  const onelineish = hashLines.length >= 10 && hashLines.length >= lines.length * 0.6
  if (onelineish) {
    const cap = 30
    if (lines.length <= cap) return null
    return {
      lines: [...lines.slice(0, cap), `… [otf] +${lines.length - cap} commit lebih lama disembunyikan`],
      reason: "git-log",
    }
  }
  // format biasa: commit <hash> / Author / Date / pesan. Pertahankan hash + baris subjek pertama.
  if (!lines.some((l) => /^commit [0-9a-f]{40}/.test(l))) return null
  const out: string[] = []
  let state: "idle" | "meta" | "subject" | "body" = "idle"
  let dropped = 0
  for (const line of lines) {
    if (/^commit [0-9a-f]{40}/.test(line)) {
      out.push(line)
      state = "meta"
      continue
    }
    if (state === "meta") {
      if (/^(Author|Date|Merge):/.test(line) || line.trim() === "") {
        dropped++
        continue
      }
      out.push(line.trim())
      state = "subject"
      continue
    }
    if (state === "subject" || state === "body") {
      if (line.trim() === "") {
        dropped++
        continue
      }
      dropped++
      state = "body"
    }
  }
  if (dropped === 0) return null
  out.push(`… [otf] ${dropped} baris metadata/isi commit disembunyikan`)
  return { lines: out, reason: "git-log" }
}

// ---------------------------------------------------------------------------
// git diff: kurangi baris konteks yang tidak berubah (sisakan 2 di sekitar perubahan)
// ---------------------------------------------------------------------------

/**
 * `git diff/show/log --stat`: baris per-file dipertahankan sebagian (15
 * pertama), sisa file diringkas jadi hitungan, dan baris ringkasan
 * ("N files changed, ...") selalu dipertahankan. Baris error ikut diselamatkan.
 */
function compressGitStat(lines: string[]): SpecificResult | null {
  const fileLine = /^\s*\S.*\|\s*\d+\s*[+-]*\s*$/
  const fileLines = lines.filter((l) => fileLine.test(l))
  if (fileLines.length < 25) return null
  const summary = lines.filter((l) => /\d+ files? changed/.test(l) || /insertion|deletion/.test(l))
  const errors = lines.filter((l) => isErrorLine(l))
  const head = fileLines.slice(0, 15)
  const omitted = fileLines.length - head.length
  const out = [`[otf] git stat: ${fileLines.length} file berubah`]
  out.push(...head)
  if (omitted > 0) out.push(`… [otf] +${omitted} file lain disembunyikan`)
  out.push(...summary)
  out.push(...errors)
  return { lines: out, reason: "git-stat" }
}

function compressGitDiff(lines: string[]): SpecificResult | null {
  if (lines.length < 40) return null
  const out: string[] = []
  let pending: string[] = []
  let droppedContext = 0

  const flush = (keepLast: number) => {
    if (pending.length === 0) return
    const drop = pending.length - keepLast
    if (drop > 0) {
      out.push(`⋮ …${drop} baris konteks tak diubah disembunyikan`)
      droppedContext += drop
    }
    out.push(...pending.slice(pending.length - keepLast))
    pending = []
  }

  for (const line of lines) {
    if (line.startsWith(" ")) {
      pending.push(line)
      continue
    }
    const isChange = (line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))
    if (isChange) {
      flush(2)
      out.push(line)
    } else {
      flush(0)
      out.push(line)
    }
  }
  flush(0)
  if (droppedContext === 0) return null
  return { lines: out, reason: "git-diff-context" }
}

// ---------------------------------------------------------------------------
// build generik: buang baris progress/compile berulang, pertahankan warning/error
// ---------------------------------------------------------------------------

const PROGRESS_RE = /^\s*(Compiling|Building\.|Downloaded|Updating|Extracting|Fetching|Resolving|Linking|Installing)\b.*$/

function compressBuild(lines: string[]): SpecificResult | null {
  let dropped = 0
  const kept: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (PROGRESS_RE.test(t) || /^[-\\|/]\s*$/.test(t)) {
      dropped++
      continue
    }
    if (t.length === 0) continue
    kept.push(line)
  }
  if (dropped < 8) return null
  const hasError = kept.some((l) => isErrorLine(l))
  const header = hasError
    ? `[otf] ${dropped} baris progress build disembunyikan`
    : `[otf] build selesai, ${dropped} baris progress disembunyikan`
  return { lines: [header, ...kept], reason: "build-progress" }
}

function compressGoVet(lines: string[]): SpecificResult | null {
  const diagRe = /^(.+?\.go:\d+(?::\d+)?:\s*.*)$/
  const diags: string[] = []
  const headers: string[] = []
  // Baris substantif non-diagnostik WAJIB dipertahankan: pada command
  // gabungan (`go vet ./...; echo MARKER`, `go vet ... | tee x`) baris
  // seperti MARKER atau ringkasan segmen lain bukan sampah vet (OTF-5).
  // Dulu semua baris non-diagnostik hilang begitu saja.
  const others: string[] = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    if (diagRe.test(t)) diags.push(t)
    else if (t.startsWith("#")) headers.push(line)
    else others.push(line)
  }
  if (!diags.length) return null
  const counts = new Map<string, number>()
  for (const d of diags) counts.set(d, (counts.get(d) ?? 0) + 1)
  const seen = new Set<string>()
  const deduped: string[] = []
  for (const d of diags) {
    if (seen.has(d)) continue
    seen.add(d)
    const n = counts.get(d) ?? 1
    deduped.push(n >= 2 ? `${d} ×${n}` : d)
  }
  const files = new Set(diags.map((d) => d.split(/:\d+/)[0]))
  // Header ringkasan hanya sepadan bila ada duplikat yang terbuang, jumlahnya
  // besar, atau memang ada baris segmen lain yang harus diselamatkan.
  // (Jaring pengaman panjang di pemanggil tetap menahan hasil yang membengkak.)
  if (deduped.length === diags.length && diags.length <= 10 && others.length === 0) return null
  return {
    lines: [`[otf] go vet: ${diags.length} diagnostik di ${files.size} file`, ...headers, ...deduped, ...others],
    reason: "go-vet",
  }
}

/** Pemisah chained exception Python ("During handling..." / "direct cause..."). */
function isChainSeparator(line: string): boolean {
  const t = line.trim()
  return t.startsWith("During handling of the above exception") || t.startsWith("The above exception was the direct cause")
}

function compressPythonTraceback(lines: string[]): SpecificResult | null {
  const tbStarts: number[] = []
  lines.forEach((l, i) => {
    if (l.startsWith("Traceback (most recent call last):")) tbStarts.push(i)
  })
  if (!tbStarts.length) return null

  // Semua baris sebelum Traceback pertama adalah log biasa (mulai program,
  // request masuk, dsb.) — jangan pernah dibuang (OTF-4).
  const pre: string[] = lines.slice(0, tbStarts[0])
  while (pre.length > 0 && pre[pre.length - 1].trim() === "") pre.pop()

  let totalFrames = 0
  let keptFrames = 0
  const body: string[] = []
  // Exception line disimpan PER blok traceback. Dulu hanya baris terakhir
  // global yang diambil, jadi exception pertama pada chained exception hilang.
  const exceptionLines: string[] = []

  // Chained exception diperlakukan sebagai satu kesatuan: tiap segmen
  // Traceback diringkas sendiri (frame terakhirnya), exception tiap segmen
  // dan baris pemisah rantainya dipertahankan apa adanya.
  for (let s = 0; s < tbStarts.length; s++) {
    const segStart = tbStarts[s]
    const segEnd = s + 1 < tbStarts.length ? tbStarts[s + 1] : lines.length
    const seg = lines.slice(segStart, segEnd)
    body.push(seg[0])

    const frameStarts: number[] = []
    seg.forEach((l, i) => {
      if (/^\s*File "/.test(l)) frameStarts.push(i)
    })
    totalFrames += frameStarts.length

    if (!frameStarts.length) {
      // Tanpa frame: pertahankan segmen apa adanya (termasuk exception-nya).
      const rest = seg.slice(1)
      body.push(...rest)
      const exc = rest.find((l) => l.trim() && !isChainSeparator(l))
      if (exc) exceptionLines.push(exc.trim())
      continue
    }

    // Post-frame pada frame terakhir: baris pertama non-kosong tanpa indent
    // setelah frame terakhir adalah exception line segmen ini (frame dan
    // baris sumbernya selalu ter-indent). Sesudahnya bisa menyusul pesan
    // multiline/pemisah chain — semua dipertahankan sebagai satu blok post.
    const lastFrameStart = frameStarts[frameStarts.length - 1]
    let postStart = seg.length
    for (let i = lastFrameStart + 1; i < seg.length; i++) {
      if (seg[i].trim() && !/^\s/.test(seg[i])) {
        postStart = i
        break
      }
    }
    if (postStart === seg.length) {
      // Cadangan: tidak ada baris col-0; pakai baris non-kosong terakhir
      // yang bukan pemisah chain sebagai exception segmen ini.
      for (let i = seg.length - 1; i > lastFrameStart; i--) {
        if (seg[i].trim() && !isChainSeparator(seg[i])) {
          postStart = i
          break
        }
      }
    }

    const frameBlocks: string[][] = frameStarts.map((fs, k) => {
      const fe = k + 1 < frameStarts.length ? frameStarts[k + 1] : postStart
      return seg.slice(fs, Math.max(fs + 1, fe))
    })
    const keepBlocks = frameBlocks.slice(-3)
    keptFrames += keepBlocks.length
    body.push(...keepBlocks.flat())

    const post = seg.slice(postStart)
    while (post.length > 0 && post[post.length - 1].trim() === "") post.pop()
    body.push(...post)
    const exc = post.find((l) => l.trim() && !isChainSeparator(l))
    if (exc) exceptionLines.push(exc.trim())
  }

  const header = `[otf] traceback Python diringkas: ${totalFrames} frame (menampilkan ${keptFrames} terakhir)`
  const out = [...pre, header, ...body]
  // Jaring pengaman: exception tiap segmen wajib ada di hasil (pertama +
  // terakhir minimal). Secara konstruksi sudah masuk via blok post; bila
  // ada yang lolos saringan di atas, tambahkan eksplisit di akhir.
  for (const e of exceptionLines) {
    if (e && !out.some((l) => l.trim() === e)) out.push(e)
  }
  return out.length < lines.length ? { lines: out, reason: "python-traceback" } : null
}

function compressListing(lines: string[]): SpecificResult | null {
  const entries = lines
    .map((l) => l.trim().replace(/^[│├└─┬─\s]+/, ""))
    .filter(Boolean)
  if (entries.length < 40) return null
  // Selamatkan baris error seperti genericCompress: baris `find:
  // '...': Permission denied` adalah anggota "grup" yang bisa tersampling
  // hilang saat daftar diringkas per direktori (OTF-6). `isErrorLine` belum
  // mengenal "Permission denied", jadi deteksinya diperluas khusus di
  // listing — lebih aman menyelamatkan daripada mengubur error.
  const isListingError = (e: string): boolean =>
    isErrorLine(e) || /permission denied|no such file or directory|input\/output error/i.test(e)

  // `ls -R` polos: seksi per direktori ("path:" lalu nama file polos). Bentuk
  // datar di bawah tidak akan pernah cocok dengannya — nama file ls -R tidak
  // mengandung "/" sehingga rasio pathLike selalu gagal. Parsingnya murah:
  // header seksi hanya muncul di awal output / setelah baris kosong.
  // (Tree polos tidak ditangani: struktur indentasinya mahal dan mudah salah.)
  {
    const lsGroups = new Map<string, string[]>()
    const lsErrors: string[] = []
    let curDir: string | null = null
    let lsTotal = 0
    let lsSingleToken = 0
    for (const rawLine of lines) {
      const t = rawLine.trim().replace(/^[│├└─┬─\s]+/, "")
      if (!t) {
        curDir = null
        continue
      }
      if (isListingError(t)) {
        lsErrors.push(t)
        continue
      }
      if (curDir === null && t.endsWith(":")) {
        curDir = t.slice(0, -1)
        if (!lsGroups.has(curDir)) lsGroups.set(curDir, [])
        continue
      }
      if (curDir !== null) {
        lsGroups.get(curDir)!.push(t)
        lsTotal++
        if (!/\s/.test(t)) lsSingleToken++
      }
    }
    if (lsGroups.size > 0 && lsTotal >= 40 && lsSingleToken / lsTotal >= 0.8) {
      const out = [`[otf] listing: ${lsTotal + lsErrors.length} entri di ${lsGroups.size} direktori`]
      if (lsErrors.length > 0) {
        out.push("[otf] baris error dari listing:")
        out.push(...lsErrors)
      }
      for (const dir of [...lsGroups.keys()].sort()) {
        const names = lsGroups.get(dir)!
        if (names.length === 0) continue
        const shown = names.slice(0, 3).join(", ")
        out.push(`${dir}/: ${names.length}${names.length > 3 ? ` — ${shown} (+${names.length - 3} lainnya)` : ` — ${shown}`}`)
      }
      if (out.length > 1) return { lines: out, reason: "listing" }
    }
  }

  const pathLike = entries.filter((e) => !/\s/.test(e) && e.includes("/")).length
  if (pathLike / entries.length < 0.8) return null
  const errorEntries = entries.filter((e) => isListingError(e))
  const groups = new Map<string, string[]>()
  for (const e of entries) {
    if (isListingError(e)) continue
    const slash = e.lastIndexOf("/")
    const dir = slash >= 0 ? e.slice(0, slash) : "."
    const base = slash >= 0 ? e.slice(slash + 1) : e
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(base)
  }
  const out = [`[otf] listing: ${entries.length} entri di ${groups.size} direktori`]
  if (errorEntries.length > 0) {
    out.push("[otf] baris error dari listing:")
    out.push(...errorEntries)
  }
  for (const dir of [...groups.keys()].sort()) {
    const names = groups.get(dir)!
    const shown = names.slice(0, 3).join(", ")
    out.push(`${dir}/: ${names.length}${names.length > 3 ? ` — ${shown} (+${names.length - 3} lainnya)` : ` — ${shown}`}`)
  }
  return { lines: out, reason: "listing" }
}

/**
 * Minify JSON hanya dengan membuang whitespace DI LUAR string.
 * Lexeme angka dan urutan kunci dipertahankan verbatim: pendekatan
 * parse->stringify lama menggerus presisi di atas 2^53 (9007199254740993
 * menjadi ...992) dan membuang duplicate key diam-diam (OTF-7).
 */
function minifyJsonWhitespace(text: string): string {
  let out = ""
  let inString = false
  let escaped = false
  for (const ch of text) {
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t") continue
    out += ch
  }
  return out
}

function compressJsonMinify(text: string): SpecificResult | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  try {
    // Parse hanya sebagai gerbang validasi — hasilnya dibuang. Yang
    // dikembalikan adalah teks asli yang di-whitespace-minify, supaya
    // bigint di atas 2^53 dan duplicate key lolos utuh (OTF-7).
    JSON.parse(trimmed)
    const minified = minifyJsonWhitespace(trimmed)
    if (minified.length > 50000 || minified.length >= text.length * 0.9) return null
    return { lines: [minified], reason: "json-minify" }
  } catch {
    return null
  }
}

/**
 * Deskripsi bentuk JSON besar yang TIDAK hemat di-minify (tetap besar
 * setelah whitespace dibuang): kolom + tipe, jumlah baris, jumlah
 * bentuk baris unik, dan 2 sampel nyata. Ini menggantikan head+tail
 * untuk JSON — head+tail membuat model tidak bisa membedakan 500
 * record dari 5. Bentuk sederhana (skalar, array pendek) -> null,
 * biarkan jalur biasa yang menangani.
 */
function jsonTypeOf(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

function shapeSignature(v: unknown): string {
  if (Array.isArray(v)) return `array<${v.map(jsonTypeOf).sort().join(",")}>`
  if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>).sort().join(",")
  return jsonTypeOf(v)
}

export function describeJsonShape(text: string): SpecificResult | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  if (rows.length < 20) return null
  const firstRow = rows[0]
  if (!firstRow || typeof firstRow !== "object" || Array.isArray(firstRow)) return null
  const keys = Object.keys(firstRow as Record<string, unknown>)
  if (keys.length === 0) return null
  const colTypes = new Map<string, Set<string>>()
  const shapes = new Set<string>()
  for (const row of rows.slice(0, 500)) {
    shapes.add(shapeSignature(row))
    if (row && typeof row === "object" && !Array.isArray(row)) {
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
        if (!colTypes.has(k)) colTypes.set(k, new Set())
        colTypes.get(k)!.add(jsonTypeOf(v))
      }
    }
  }
  const cols = keys.map((k) => `${k}:${[...(colTypes.get(k) ?? [])].sort().join("|")}`).join(", ")
  const samples = rows.slice(0, 2).map((r) => JSON.stringify(r).slice(0, 300))
  const lines = [
    `[otf-json] ${rows.length} baris, ${shapes.size} bentuk unik`,
    `kolom: ${cols}`,
    `sampel 1: ${samples[0] ?? ""}`,
    ...(samples[1] ? [`sampel 2: ${samples[1]}`] : []),
  ]
  return { lines, reason: "json-shape" }
}

// ---------------------------------------------------------------------------
// generik: dedupe berurutan, baris kosong, noise, pemotongan head+tail
// ---------------------------------------------------------------------------

function dedupeConsecutive(lines: string[]): { lines: string[]; changed: boolean } {
  const out: string[] = []
  let changed = false
  let i = 0
  while (i < lines.length) {
    let j = i + 1
    while (j < lines.length && lines[j] === lines[i]) j++
    const count = j - i
    if (count >= 3) {
      out.push(`${lines[i]} ×${count}`)
      changed = true
    } else {
      for (let k = i; k < j; k++) out.push(lines[k])
    }
    i = j
  }
  return { lines: out, changed }
}

/** Dedupe baris warning/deprecation yang sama persis walau tidak berurutan (≥3 kemunculan). */
function dedupeWarningLines(lines: string[]): { lines: string[]; changed: boolean } {
  const counts = new Map<string, number>()
  for (const l of lines) {
    if (/\b(warn|warning|deprecat)/i.test(l)) counts.set(l, (counts.get(l) ?? 0) + 1)
  }
  const seen = new Set<string>()
  const out: string[] = []
  let changed = false
  for (const l of lines) {
    const n = counts.get(l) ?? 0
    if (n >= 3) {
      if (seen.has(l)) {
        changed = true
        continue
      }
      seen.add(l)
      out.push(`${l} ×${n}`)
    } else {
      out.push(l)
    }
  }
  return { lines: out, changed }
}

function collapseBlanks(lines: string[]): string[] {
  const out: string[] = []
  let blankRun = 0
  for (const l of lines) {
    if (l.trim() === "") {
      blankRun++
      if (blankRun <= 1) out.push(l)
    } else {
      blankRun = 0
      out.push(l)
    }
  }
  while (out.length > 0 && out[0].trim() === "") out.shift()
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop()
  return out
}

const NOISE_RE =
  /^\s*[-\\|/]+\s*$|^[^\w]*[━─=>#*]{3,}\s*\d+%|^\s*(Get:|Hit:|Ign:)\s|^\s*Downloading\s|^\s*Extracting\s/i

function truncateLongLines(lines: string[]): string[] {
  return lines.map((l) => {
    if (l.length <= 2000) return l
    return `${l.slice(0, 1200)} …[otf: baris dipotong dari ${l.length} char]… ${l.slice(-300)}`
  })
}

/**
 * Collapse baris identik yang tersebar (bukan berurutan) bila muncul sangat
 * sering (≥5×): kemunculan pertama dipertahankan dengan penanda `×n`, sisanya
 * dibuang. Hanya baris log-like (panjang, bukan baris penutup kurung, bukan
 * error) yang disentuh — baris seperti `}` atau `]` dari output kode tidak
 * pernah diringkas di sini, karena posisinya membawa makna struktural.
 */
function dedupeRepeatedLines(lines: string[]): { lines: string[]; changed: boolean } {
  const counts = new Map<string, number>()
  for (const l of lines) {
    const t = l.trim()
    if (t.length < 12 || isErrorLine(l)) continue
    if (/^[}\])>,.:;-]/.test(t)) continue
    if (!/[A-Za-z]{4,}/.test(t)) continue
    counts.set(l, (counts.get(l) ?? 0) + 1)
  }
  const repeated = new Set([...counts].filter(([, n]) => n >= 5).map(([l]) => l))
  if (repeated.size === 0) return { lines, changed: false }
  const seen = new Set<string>()
  const out: string[] = []
  let changed = false
  for (const l of lines) {
    if (repeated.has(l)) {
      if (seen.has(l)) {
        changed = true
        continue
      }
      seen.add(l)
      out.push(`${l} ×${counts.get(l)}`)
    } else {
      out.push(l)
    }
  }
  return { lines: out, changed }
}

function genericCompress(
  inputLines: string[],
  opts: ResolvedOptions,
  failed: boolean,
): SpecificResult | null {
  let lines = collapseBlanks(inputLines)
  let changed = lines.length !== inputLines.length

  const deduped = dedupeConsecutive(lines)
  lines = deduped.lines
  changed = changed || deduped.changed

  const warnDeduped = dedupeWarningLines(lines)
  lines = warnDeduped.lines
  changed = changed || warnDeduped.changed

  const repeatedDeduped = dedupeRepeatedLines(lines)
  lines = repeatedDeduped.lines
  changed = changed || repeatedDeduped.changed

  if (!failed) {
    const before = lines.length
    lines = lines.filter((l) => !NOISE_RE.test(l))
    changed = changed || lines.length !== before
  }

  const truncated = truncateLongLines(lines)
  if (truncated.some((l, i) => l !== lines[i])) changed = true
  lines = truncated

  const threshold = failed && opts.mode === "safe" ? Math.max(opts.maxLines * 4, 500) : opts.maxLines
  if (lines.length <= threshold) {
    return changed ? { lines, reason: "generic-cleanup" } : null
  }

  const head = lines.slice(0, opts.headLines)
  const tail = lines.slice(lines.length - opts.tailLines)
  const middle = lines.slice(opts.headLines, lines.length - opts.tailLines)

  // Selamatkan baris error (beserta konteks bila gagal) dari bagian yang dipotong.
  const rescued: string[] = []
  const rescuedIdx = new Set<number>()
  const ctxRadius = failed ? 2 : 0
  middle.forEach((line, idx) => {
    if (rescued.length >= 60) return
    if (isErrorLine(line)) {
      for (let k = Math.max(0, idx - ctxRadius); k <= Math.min(middle.length - 1, idx + ctxRadius); k++) {
        if (!rescuedIdx.has(k)) {
          rescuedIdx.add(k)
          rescued.push(middle[k])
        }
      }
    }
  })

  const omitted = middle.length - rescuedIdx.size
  const marker = `… [otf] ${omitted} baris dihilangkan dari total ${lines.length} baris …`
  const out = [...head, marker]
  if (rescued.length > 0) {
    out.push("[otf] baris error dari bagian yang dihilangkan:")
    out.push(...rescued)
  }
  out.push(...tail)
  return { lines: out, reason: "generic-truncate" }
}

// ---------------------------------------------------------------------------
// compressor output tool grep/glob bawaan (opt-in lewat opsi tools)
// ---------------------------------------------------------------------------

function toolResult(raw: string, output: string, reason: string, opts: ResolvedOptions): CompressResult {
  // Jaring pengaman (OTF-3): jalur shell sudah punya guard serupa, jalur
  // grep/glob belum — pengelompokan per file bisa saja EXPAND output
  // (header per file + footer statistik) alih-alih memangkasnya.
  if (output.length >= raw.length) {
    return {
      output: raw,
      changed: false,
      reason: "passthrough",
      beforeChars: raw.length,
      afterChars: raw.length,
      beforeLines: splitLines(raw).length,
      afterLines: splitLines(raw).length,
      savedPercent: 0,
      beforeTokens: estimateTokens(raw),
      afterTokens: estimateTokens(raw),
    }
  }
  let out = output
  if (opts.stats && raw.length - out.length > 150) {
    const pct = Math.round(((raw.length - out.length) / raw.length) * 100)
    out = `${out}\n[otf] hemat ${pct}% (${raw.length}→${out.length} char, ${reason})`
  }
  return {
    output: out,
    changed: out !== raw,
    reason,
    beforeChars: raw.length,
    afterChars: out.length,
    beforeLines: splitLines(raw).length,
    afterLines: splitLines(out).length,
    savedPercent: raw.length ? Math.max(0, Math.round(((raw.length - out.length) / raw.length) * 100)) : 0,
    beforeTokens: estimateTokens(raw),
    afterTokens: estimateTokens(out),
  }
}

export function compressGrepOutput(text: string, rawOptions?: Record<string, unknown> | null): CompressResult {
  const opts = resolveOptions(rawOptions)
  const lines = splitLines(text)
  if (!opts.enabled || !text || (lines.length < opts.minLines && text.length < opts.minBytes)) {
    return toolResult(text, text, "passthrough", opts)
  }
  const matchRe = /^(.+?):(\d+)[:\-](.*)$/
  const groups = new Map<string, string[]>()
  const unmatched: string[] = []
  for (const line of lines) {
    const m = line.match(matchRe)
    if (m && !m[1].includes("://")) {
      if (!groups.has(m[1])) groups.set(m[1], [])
      groups.get(m[1])!.push(line)
    } else {
      unmatched.push(line)
    }
  }
  const totalMatches = [...groups.values()].reduce((a, g) => a + g.length, 0)
  if (!totalMatches) return toolResult(text, text, "passthrough", opts)

  const perFile = 10
  const out: string[] = [`[otf] grep: ${totalMatches} match di ${groups.size} file (maks ${perFile}/file)`]
  for (const [file, matches] of groups) {
    out.push(`${file} (${matches.length}):`)
    const selected: string[] = []
    matches.forEach((line, idx) => {
      if (idx < perFile) selected.push(line)
      else if (isErrorLine(line) && selected.length < perFile + 5) selected.push(line)
    })
    for (const l of selected) out.push(`  ${l}`)
    const omitted = matches.length - selected.length
    if (omitted > 0) out.push(`  … +${omitted} match lain di file ini`)
  }
  for (const u of unmatched) if (u.trim()) out.push(u)
  let resultLines = out
  let reason = "grep-group"
  if (resultLines.length > opts.maxLines * 2) {
    const g = genericCompress(resultLines, opts, false)
    if (g) {
      resultLines = g.lines
      reason = `${reason}+${g.reason}`
    }
  }
  return toolResult(text, joinLines(resultLines), reason, opts)
}

export function compressGlobOutput(text: string, rawOptions?: Record<string, unknown> | null): CompressResult {
  const opts = resolveOptions(rawOptions)
  const lines = splitLines(text).filter((l) => l.trim() !== "")
  if (!opts.enabled || !text || (lines.length < opts.minLines && text.length < opts.minBytes)) {
    return toolResult(text, text, "passthrough", opts)
  }
  if (lines.length <= opts.maxLines) return toolResult(text, text, "passthrough", opts)
  const groups = new Map<string, string[]>()
  for (const line of lines) {
    const p = line.trim()
    const slash = p.lastIndexOf("/")
    const dir = slash >= 0 ? p.slice(0, slash) : "."
    const base = slash >= 0 ? p.slice(slash + 1) : p
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(base)
  }
  const out = [`[otf] glob: ${lines.length} path di ${groups.size} direktori`]
  for (const dir of [...groups.keys()].sort()) {
    const names = groups.get(dir)!
    const shown = names.slice(0, 3).join(", ")
    out.push(`${dir}/: ${names.length}${names.length > 3 ? ` — ${shown} (+${names.length - 3} lainnya)` : ` — ${shown}`}`)
    if (out.length >= opts.maxLines) {
      out.push(`… [otf] grup direktori sisanya tidak ditampilkan; persempit pola glob`)
      break
    }
  }
  return toolResult(text, joinLines(out), "glob-group", opts)
}

// ---------------------------------------------------------------------------
// klasifikasi command
// ---------------------------------------------------------------------------

/**
 * Netralkan isi string quoted menjadi `""` sebelum klasifikasi, supaya
 * kata di dalam quote tidak memberi false-positive:
 * `echo "go test passed"` harusnya generic, bukan go-test (OTF-8).
 * Tokennya tetap ada sebagai `""` agar argumen quoted (mis. path pada
 * `git -C "/repo saya" status`) tetap terhitung satu token.
 */
function stripQuotedStrings(command: string): string {
  let out = ""
  let quote = ""
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote && command[i - 1] !== "\\") quote = ""
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      out += '""'
      continue
    }
    out += c
  }
  return out
}

// Opsi global git bisa membawa nilai: `-C <path>`, `-c <key>=<val>`,
// `--git-dir <path>` — pola lama `(?:-\S+\s+)*` gagal pada `git -C /repo
// status` karena `/repo` bukan token ber-awalan `-` (OTF-8).
const GIT_OPTS = String.raw`(?:(?:-C|-c|--git-dir|--work-tree|--namespace)\s+\S+\s+|-\S+\s+)*`

export function classifySegment(rawSeg: string): string {
  const c = stripQuotedStrings(rawSeg)
  if (new RegExp(String.raw`\bgit\s+${GIT_OPTS}status\b`).test(c)) return "git-status"
  if (/\s--(?:stat|shortstat)\b/.test(c) && new RegExp(String.raw`\bgit\s+${GIT_OPTS}(?:diff|show|log)\b`).test(c)) return "git-stat"
  if (new RegExp(String.raw`\bgit\s+${GIT_OPTS}log\b`).test(c)) return "git-log"
  if (new RegExp(String.raw`\bgit\s+${GIT_OPTS}diff\b`).test(c)) return "git-diff"
  if (new RegExp(String.raw`\bgit\s+${GIT_OPTS}show\b`).test(c)) return "git-log"
  if (/\bgo\s+test\b/.test(c)) return "go-test"
  if (/\bv\s+(?:-\S+\s+)*test\b/.test(c)) return "v-test"
  if (/\bcargo\s+test\b/.test(c)) return "cargo-test"
  if (/\bcargo\s+bench\b/.test(c)) return "cargo-bench"
  if (/\bcargo\s+(build|clippy|check)\b/.test(c)) return "cargo-build"
  if (/\brustfmt\b/.test(c) || /\brustc\b/.test(c)) return "rust-diagnostic"
  // Alt `-m pytest` dihapus: `\bpytest\b` sudah cocok di kata pytest-nya (OTF-8 cabang mati).
  if (/\bgithub-actions\b/.test(c)) return "github-actions"
  if (/\bpytest\b/.test(c)) return "pytest"
  if (/\bgo\s+vet\b/.test(c)) return "go-vet"
  if (/\bpython3?\b/.test(c)) return "python-traceback"
  if (/(?:^|\s)(?:ls|find|tree)\s/.test(c)) return "listing"
  if (/\b(jest|vitest|mocha)\b/.test(c) || /\bbun\s+test\b/.test(c) || /\bdeno\s+test\b/.test(c)) return "node-test"
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/.test(c)) return "node-test"
  // Alt `go vet` di cabang ini mati (sudah ditangani di atas) — sisakan build saja (OTF-8).
  if (/\bgo\s+build\b/.test(c) || /\btsc\b/.test(c) || /\bv\s+(?:-\S+\s+)*(?:build|vet|check)\b/.test(c)) return "build"
  if (/\b(?:npm|pnpm|yarn|bun)\s+.*\b(build|test)\b/.test(c) || /\bmake\b/.test(c)) return "build"
  return "generic"
}

/**
 * Pecah command gabungan pada && / || / ; / newline / | di luar quote.
 * Newline dan pipe ikut jadi pemisah supaya command gabungan seperti
 * `go vet ./...\necho MARKER` atau `go vet ... | tee x` tidak kehilangan
 * segmen lain hanya karena pisahannya bukan `;`/`&&` (OTF-5).
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = []
  let quote = ""
  let start = 0
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote && command[i - 1] !== "\\") quote = ""
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    const two = command.slice(i, i + 2)
    if (two === "&&" || two === "||") {
      segments.push(command.slice(start, i))
      i++
      start = i + 1
    } else if (c === ";" || c === "\n" || c === "|") {
      segments.push(command.slice(start, i))
      start = i + 1
    }
  }
  segments.push(command.slice(start))
  return segments.map((s) => s.trim()).filter(Boolean)
}

/**
 * Klasifikasi peka-segment: jenis diambil dari segmen non-generic
 * pertama dari kiri, supaya command gabungan tidak salah label hanya
 * karena prioritas regex lama.
 */
function classify(command: string): string {
  // Quote dinetralkan sebelum pecah segmen: pemisah di dalam quote
  // (mis. `echo "a; go test"`) bukan pemisah command sungguhan (OTF-8).
  for (const seg of splitCommandSegments(stripQuotedStrings(command))) {
    const kind = classifySegment(seg)
    if (kind !== "generic") return kind
  }
  return "generic"
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

export function compressShellOutput(
  command: string,
  raw: string,
  rawOptions?: Record<string, unknown> | null,
  status: "completed" | "error" = "completed",
): CompressResult {
  const opts = resolveOptions(rawOptions)
  const unchanged = (output: string): CompressResult => ({
    output,
    changed: false,
    reason: "passthrough",
    beforeChars: raw.length,
    afterChars: output.length,
    beforeLines: splitLines(raw).length,
    afterLines: splitLines(output).length,
    savedPercent: 0,
    beforeTokens: estimateTokens(raw),
    afterTokens: estimateTokens(output),
  })

  if (!opts.enabled || !raw || raw.trim() === "") return unchanged(raw)

  let text = opts.stripAnsi ? stripAnsi(raw) : raw
  text = normalizeCR(text)
  const lines = splitLines(text)
  const kind = classify(command)
  const failed =
    status === "error" ||
    lines.some((l) => /exit code[:\s]*[1-9]\d*/i.test(l)) ||
    (kind === "go-vet"
      ? lines.some((l) => /\.go:\d+/.test(l))
      : kind !== "go-test" && kind !== "v-test" && kind !== "cargo-test" && kind !== "node-test" && kind !== "pytest" && lines.some((l) => isErrorLine(l)))

  const candidate = lines.length >= opts.minLines || text.length >= opts.minBytes

  let specific: SpecificResult | null = null
  // JSON dicek dari bentuknya SEBELUM switch per-kind (OTF-7): dulu hanya
  // cabang default yang mencoba minify, jadi output JSON dari command
  // python (terklasifikasi python-traceback) tidak pernah sampai ke sana.
  // compressJsonMinify tetap menjadi gerbangnya: bentuk tak diawali {/[
  // atau JSON tak valid / tak hemat -> null, switch normal yang berjalan.
  const trimmedText = text.trim()
  if (trimmedText.startsWith("{") || trimmedText.startsWith("[")) {
    specific = compressJsonMinify(text)
    // JSON yang tetap besar sesudah minify (atau minify tidak hemat):
    // ringkas jadi deskripsi bentuk, bukan head+tail yang menyesatkan.
    if (!specific) specific = describeJsonShape(text)
  }
  if (!specific) switch (kind) {
    case "go-test":
      specific = compressGoTest(lines)
      break
    case "v-test":
      specific = compressVTest(lines)
      break
    case "cargo-test":
      specific = compressCargoTest(lines)
      break
    case "cargo-bench":
      specific = compressCargoBench(lines)
      break
    case "rust-diagnostic":
      specific = compressRustDiagnostics(lines)
      break
    case "cargo-build":
    case "build":
      // Mode safe pada kegagalan build tetap boleh: hanya baris progress yang dibuang.
      specific = compressBuild(lines)
      break
    case "github-actions":
      specific = compressGitHubActions(lines)
      break
    case "node-test":
      specific = compressNodeTest(lines)
      break
    case "pytest":
      specific = compressPytest(lines)
      break
    case "git-status":
      specific = compressGitStatus(lines)
      break
    case "git-log":
      specific = compressGitLog(lines, command)
      break
    case "git-stat":
      specific = compressGitStat(lines)
      break
    case "git-diff":
      specific = compressGitDiff(lines)
      break
    case "go-vet":
      specific = compressGoVet(lines)
      break
    case "python-traceback":
      specific = compressPythonTraceback(lines)
      break
    case "listing":
      specific = compressListing(lines)
      break
    default:
      // JSON sudah dicek di atas sebelum switch; di sini tidak perlu lagi.
      specific = null
      break
  }

  let resultLines: string[] | null = null
  let reason = "passthrough"

  if (specific) {
    resultLines = specific.lines
    reason = specific.reason
    // Kompresi khusus bisa tetap menyisakan output super panjang; lanjutkan ke generik bila perlu.
    if (resultLines.length > opts.maxLines && !(failed && opts.mode === "safe")) {
      const g = genericCompress(resultLines, opts, failed)
      if (g) {
        resultLines = g.lines
        reason = `${specific.reason}+${g.reason}`
      }
    }
  } else if (candidate) {
    const g = genericCompress(lines, opts, failed)
    if (g) {
      resultLines = g.lines
      reason = g.reason
    }
  } else if (text !== raw) {
    // Output kecil: hanya ANSI/CR yang dibersihkan, tanpa pemotongan lain.
    resultLines = lines
    reason = "ansi-strip"
  }

  if (!resultLines) return unchanged(opts.stripAnsi ? text : raw)

  let output = joinLines(resultLines)

  // Jaring pengaman: hasil tidak boleh lebih panjang dari aslinya.
  if (output.length >= text.length) return unchanged(opts.stripAnsi ? text : raw)

  const beforeChars = raw.length
  if (opts.stats && beforeChars - output.length > 150) {
    const pct = Math.round(((beforeChars - output.length) / beforeChars) * 100)
    output = `${output}\n[otf] hemat ${pct}% (${beforeChars}→${output.length} char, ${reason})`
  }

  const savedPercent = beforeChars > 0 ? Math.round(((beforeChars - output.length) / beforeChars) * 100) : 0
  return {
    output,
    changed: output !== raw,
    reason,
    beforeChars,
    afterChars: output.length,
    beforeLines: splitLines(raw).length,
    afterLines: splitLines(output).length,
    savedPercent: Math.max(0, savedPercent),
    beforeTokens: estimateTokens(raw),
    afterTokens: estimateTokens(output),
  }
}
