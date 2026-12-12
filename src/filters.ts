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
// klasifikasi command
// ---------------------------------------------------------------------------

function classify(command: string): string {
  const c = command
  if (/\bgit\s+(?:-\S+\s+)*status\b/.test(c)) return "git-status"
  if (/\bgit\s+(?:-\S+\s+)*log\b/.test(c)) return "git-log"
  if (/\bgit\s+(?:-\S+\s+)*diff\b/.test(c)) return "git-diff"
  if (/\bgo\s+test\b/.test(c)) return "go-test"
  if (/\bcargo\s+test\b/.test(c)) return "cargo-test"
  if (/\bcargo\s+(build|clippy|check)\b/.test(c)) return "cargo-build"
  if (/\bpytest\b/.test(c) || /\bpython3?\s+-m\s+pytest\b/.test(c)) return "pytest"
  if (/\b(jest|vitest|mocha)\b/.test(c) || /\bbun\s+test\b/.test(c) || /\bdeno\s+test\b/.test(c)) return "node-test"
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/.test(c)) return "node-test"
  if (/\bgo\s+(vet|build)\b/.test(c) || /\btsc\b/.test(c)) return "build"
  if (/\b(?:npm|pnpm|yarn|bun)\s+.*\b(build|test)\b/.test(c) || /\bmake\b/.test(c)) return "build"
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
  })

  if (!opts.enabled || !raw || raw.trim() === "") return unchanged(raw)

  let text = opts.stripAnsi ? stripAnsi(raw) : raw
  text = normalizeCR(text)
  const lines = splitLines(text)
  const kind = classify(command)
  const failed =
    status === "error" ||
    lines.some((l) => /exit code[:\s]*[1-9]\d*/i.test(l)) ||
    (kind !== "go-test" && kind !== "cargo-test" && kind !== "node-test" && kind !== "pytest" && lines.some((l) => isErrorLine(l)))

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
    default:
      specific = null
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
  }
}
