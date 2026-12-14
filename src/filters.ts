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

/** Estimasi token kasar: karakter CJK ~1 token/char, sisanya ~4 char/token. */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g)?.length ?? 0
  return Math.max(1, cjk + Math.ceil((text.length - cjk) / 4))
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
  return `${text.length}:${h1.toString(16)}${h2.toString(16)}`
}

export function dedupeMarker(command: string, beforeChars: number, beforeLines: number, fingerprint: string): string {
  return `[otf] output identik dengan panggilan ${command ? `"${command}" ` : ""}sebelumnya dalam sesi ini (${beforeLines} baris, ${beforeChars} char, sidik ${fingerprint}) — tidak dikirim ulang. Jalankan perintahnya lagi bila konteks sebelumnya sudah terpotong/ter-compact.`
}

const num = (v: unknown, fallback: number, min: number): number => {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback
  return Math.max(min, n)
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
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    if (diagRe.test(t)) diags.push(t)
    else if (t.startsWith("#")) headers.push(line)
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
  // header ringkasan hanya sepadan bila ada duplikat yang terbuang atau jumlahnya besar
  if (deduped.length === diags.length && diags.length <= 10) return null
  return {
    lines: [`[otf] go vet: ${diags.length} diagnostik di ${files.size} file`, ...headers, ...deduped],
    reason: "go-vet",
  }
}

function compressPythonTraceback(lines: string[]): SpecificResult | null {
  const tbIdx = lines.findIndex((l) => l.startsWith("Traceback (most recent call last):"))
  if (tbIdx < 0) return null
  const nonEmpty = lines.map((l, i) => ({ l, i })).filter((x) => x.l.trim())
  const exceptionLine = nonEmpty[nonEmpty.length - 1]?.l.trim() ?? ""
  const frameStarts: number[] = []
  lines.forEach((l, i) => {
    if (/^\s*File "/.test(l)) frameStarts.push(i)
  })
  if (!frameStarts.length) {
    return lines.length > 10 ? { lines: [lines[tbIdx], exceptionLine], reason: "python-traceback" } : null
  }
  const blocks: string[][] = frameStarts.map((start, k) => {
    const end = k + 1 < frameStarts.length ? frameStarts[k + 1] : lines.length - 1
    return lines.slice(start, Math.max(start + 1, end)).filter((l) => l.trim() !== exceptionLine || start === frameStarts[frameStarts.length - 1])
  })
  const keep = blocks.slice(-3)
  const keptLines = keep.flat()
  const out = [
    `[otf] traceback Python diringkas: ${frameStarts.length} frame (menampilkan ${keep.length} terakhir)`,
    ...keptLines,
    ...(exceptionLine && !keptLines.includes(exceptionLine) ? [exceptionLine] : []),
  ]
  return out.length < lines.length ? { lines: out, reason: "python-traceback" } : null
}

function compressListing(lines: string[]): SpecificResult | null {
  const entries = lines
    .map((l) => l.trim().replace(/^[│├└─┬─\s]+/, ""))
    .filter(Boolean)
  if (entries.length < 40) return null
  const pathLike = entries.filter((e) => !/\s/.test(e) && e.includes("/")).length
  if (pathLike / entries.length < 0.8) return null
  const groups = new Map<string, string[]>()
  for (const e of entries) {
    const slash = e.lastIndexOf("/")
    const dir = slash >= 0 ? e.slice(0, slash) : "."
    const base = slash >= 0 ? e.slice(slash + 1) : e
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir)!.push(base)
  }
  const out = [`[otf] listing: ${entries.length} entri di ${groups.size} direktori`]
  for (const dir of [...groups.keys()].sort()) {
    const names = groups.get(dir)!
    const shown = names.slice(0, 3).join(", ")
    out.push(`${dir}/: ${names.length}${names.length > 3 ? ` — ${shown} (+${names.length - 3} lainnya)` : ` — ${shown}`}`)
  }
  return { lines: out, reason: "listing" }
}

function compressJsonMinify(text: string): SpecificResult | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
  try {
    const parsed = JSON.parse(trimmed)
    const minified = JSON.stringify(parsed)
    if (minified.length > 50000 || minified.length >= text.length * 0.9) return null
    return { lines: [minified], reason: "json-minify" }
  } catch {
    return null
  }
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
    if (l.length <= 4000) return l
    return `${l.slice(0, 2000)} …[otf: baris dipotong dari ${l.length} char]… ${l.slice(-500)}`
  })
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

function classifySegment(c: string): string {
  if (/\bgit\s+(?:-\S+\s+)*status\b/.test(c)) return "git-status"
  if (/\bgit\s+(?:-\S+\s+)*log\b/.test(c)) return "git-log"
  if (/\bgit\s+(?:-\S+\s+)*diff\b/.test(c)) return "git-diff"
  if (/\bgo\s+test\b/.test(c)) return "go-test"
  if (/\bcargo\s+test\b/.test(c)) return "cargo-test"
  if (/\bcargo\s+(build|clippy|check)\b/.test(c)) return "cargo-build"
  if (/\bpytest\b/.test(c) || /\bpython3?\s+-m\s+pytest\b/.test(c)) return "pytest"
  if (/\bgo\s+vet\b/.test(c)) return "go-vet"
  if (/\bpython3?\b/.test(c)) return "python-traceback"
  if (/(?:^|\s)(?:ls|find|tree)\s/.test(c)) return "listing"
  if (/\b(jest|vitest|mocha)\b/.test(c) || /\bbun\s+test\b/.test(c) || /\bdeno\s+test\b/.test(c)) return "node-test"
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/.test(c)) return "node-test"
  if (/\bgo\s+(vet|build)\b/.test(c) || /\btsc\b/.test(c)) return "build"
  if (/\b(?:npm|pnpm|yarn|bun)\s+.*\b(build|test)\b/.test(c) || /\bmake\b/.test(c)) return "build"
  return "generic"
}

/** Pecah command gabungan pada && / || / ; di luar quote. */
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
    } else if (c === ";") {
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
  for (const seg of splitCommandSegments(command)) {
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
      : kind !== "go-test" && kind !== "cargo-test" && kind !== "node-test" && kind !== "pytest" && lines.some((l) => isErrorLine(l)))

  const candidate = lines.length >= opts.minLines || text.length >= opts.minBytes

  let specific: SpecificResult | null = null
  switch (kind) {
    case "go-test":
      specific = compressGoTest(lines)
      break
    case "cargo-test":
      specific = compressCargoTest(lines)
      break
    case "cargo-build":
    case "build":
      // Mode safe pada kegagalan build tetap boleh: hanya baris progress yang dibuang.
      specific = compressBuild(lines)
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
    case "git-diff":
      if (!/--stat\b|--shortstat\b/.test(command)) specific = compressGitDiff(lines)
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
      specific = candidate ? compressJsonMinify(text) : null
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
