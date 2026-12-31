import { Plugin } from "@opencode/plugin"
import {
  HARD_BLOCKED_TOOLS,
  applySessionDedupe,
  compressGlobOutput,
  compressGrepOutput,
  compressShellOutput,
  disciplineNudge,
  RepeatCommandGuard,
  extractCommand,
  isSoftTool,
  matchTool,
  resolveOptions,
  softOptions,
  type CompressResult,
  type SessionDedupeCache,
} from "./filters.ts"
import { OtfRpc, type OtfStats } from "./rpc.ts"
import { fetchWindow, listStoredOutputs, searchStoredOutputs, storeFullOutput } from "./full-store.ts"
import { formatUsageReport, resolveOtfDbPath, runUsageReport } from "./usage.ts"

// OTF (OpenCode Token Filter): plugin yang memangkas output terlalu panjang sebelum masuk konteks LLM.
// Implementasi native TypeScript: tidak ada binary eksternal dan tidak ada
// command yang di-rewrite — output tool `shell`
// dikompresi setelah eksekusi (execute.after), error selalu dipertahankan.

const commandsByCall = new Map<string, string>()

// Penjaga loop command (anti-loop): menghitung command identik per
// sesi DAN per workdir; nudge hanya pada pengulangan ke-3. Per-workdir
// penting: perintah gerbang yang sah (mis. `npm run typecheck`)
// dijalankan ulang di repo berbeda bukan loop manual. Bounded di
// dalam guard itu sendiri.
const repeatGuard = new RepeatCommandGuard()
const workdirOf = (input: any): string => {
  const wd = typeof input?.workdir === "string" ? input.workdir : typeof input?.cwd === "string" ? input.cwd : ""
  return wd.trim()
}
const repeatKeyFor = (sessionID: string, command: string, workdir = "") =>
  `${sessionID}|${workdir}|${command.trim().replace(/\s+/g, " ").slice(0, 500)}`

// Rantai persist statistik module-level: menserialkan tulis antar
// closure setup() dalam satu proses (setup bisa berjalan per sesi).
let statsPersistChain: Promise<void> = Promise.resolve()

function remember(id: unknown, command: string) {
  if (!command) return
  commandsByCall.set(String(id), command)
  // cegah kebocoran memori bila call tidak pernah mencapai execute.after
  if (commandsByCall.size > 500) {
    const oldest = commandsByCall.keys().next().value
    if (oldest) commandsByCall.delete(oldest)
  }
}

function take(id: unknown): string | undefined {
  const key = String(id)
  const value = commandsByCall.get(key)
  commandsByCall.delete(key)
  return value
}

/** Baca teks utama result tool; hanya bentuk yang aman untuk diganti yang diproses. */
function readResultText(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined
  const r = result as { output?: unknown; content?: unknown }
  if (typeof r.output === "string") return r.output
  if (typeof r.content === "string") return r.content
  if (Array.isArray(r.content)) {
    const texts = r.content.filter(
      (part): part is { type: "text"; text: string } =>
        !!part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
    )
    // hanya kompres bila seluruh isi adalah teks
    if (texts.length > 0 && texts.length === r.content.length) return texts.map((p) => p.text).join("\n")
  }
  return undefined
}

function withResultText(result: unknown, text: string): Record<string, unknown> {
  const r = result as Record<string, unknown>
  const next: Record<string, unknown> = { ...r }
  if (typeof r.output === "string") next.output = text
  else if (typeof r.content === "string") next.content = text
  else if (Array.isArray(r.content)) next.content = [{ type: "text", text }]
  return next
}

export default {
  ...Plugin.define({
    id: "otf",
    async setup(ctx) {
      const options = resolveOptions(ctx.options as Record<string, unknown>)
      console.log(
        `[otf] aktif (mode=${options.mode}, tools=${options.tools.join(",")}, maxLines=${options.maxLines})`,
      )

      // Statistik untuk penanda TUI (footer/toast/perintah /otf). Didaftarkan
      // sebelum cek `enabled` supaya TUI tetap bisa membaca status nonaktif.
      // Statistik PER SESI untuk penanda TUI: satu bucket per sessionID,
      // dipersistensikan ke storage plugin (record sesi lama di-prune:
      // maks. 100 sesi, umur 30 hari) supaya detail tidak hilang saat
      // server restart, tapi juga tidak menumpuk jadi satu total abadi.
      // Counter bucket juga auto-reset tiap 24 jam (jendela bergulir dari
      // kompresi pertama pada jendela berjalan, `windowStartAt`) — sesi
      // yang sama tidak menumpuk angka selamanya. Bucket lama tanpa
      // `windowStartAt` dijangkarkan ke `updatedAt` terakhirnya.
      // Tanpa sessionID eksplisit, handler menjawab bucket sesi terakhir
      // yang aktif — TUI tidak punya akses sessionID aktifnya sendiri.
      const DAY_MS = 24 * 60 * 60 * 1000
      const MAX_TOOL_STATS = 32
      type ToolStat = { count: number; beforeChars: number; afterChars: number }
      type StatsBucket = {
        compressed: number
        beforeChars: number
        afterChars: number
        lastReason: string
        updatedAt: number
        windowStartAt: number
        byTool: Record<string, ToolStat>
      }
      const emptyBucket = (): StatsBucket => ({
        compressed: 0,
        beforeChars: 0,
        afterChars: 0,
        lastReason: "",
        updatedAt: 0,
        windowStartAt: Date.now(),
        byTool: {},
      })
      const pruneToolMap = (m: Record<string, ToolStat>): Record<string, ToolStat> => {
        const keys = Object.keys(m)
        if (keys.length <= MAX_TOOL_STATS) return m
        return Object.fromEntries(
          Object.entries(m)
            .sort((a, b) => b[1].afterChars - a[1].afterChars)
            .slice(0, MAX_TOOL_STATS),
        )
      }
      const parseByTool = (raw: unknown): Record<string, ToolStat> => {
        const out: Record<string, ToolStat> = {}
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
        const nonNeg = (v: unknown) => (Number.isFinite(v) ? Math.max(0, Number(v)) : 0)
        for (const [tool, v] of Object.entries(raw as Record<string, any>)) {
          if (!v || typeof v !== "object") continue
          out[tool] = { count: nonNeg(v.count), beforeChars: nonNeg(v.beforeChars), afterChars: nonNeg(v.afterChars) }
        }
        return pruneToolMap(out)
      }
      const topToolsOf = (b: StatsBucket, limit = 8) =>
        Object.entries(b.byTool ?? {})
          .map(([tool, s]) => ({ tool, count: s.count, beforeChars: s.beforeChars, afterChars: s.afterChars }))
          .sort((a, b2) => b2.afterChars - a.afterChars)
          .slice(0, limit)
      const buckets = new Map<string, StatsBucket>()
      let lastSessionId = "__default__"
      // Nolkan counter bila jendela 24 jam bucket ini sudah lewat.
      // Mengembalikan true bila bucket berubah (reset atau jangkar baru)
      // sehingga pemanggil bisa mempersistensikan bentuk terbarunya.
      const normalizeDailyBucket = (b: StatsBucket, now = Date.now()): boolean => {
        const anchor = b.windowStartAt > 0 ? b.windowStartAt : b.updatedAt
        if (!anchor) {
          b.windowStartAt = now
          return true
        }
        if (now - anchor >= DAY_MS) {
          b.compressed = 0
          b.beforeChars = 0
          b.afterChars = 0
          b.lastReason = ""
          b.byTool = {}
          b.windowStartAt = now
          return true
        }
        if (!b.windowStartAt) {
          b.windowStartAt = anchor
          return true
        }
        return false
      }
      const pruneBuckets = () => {
        const cutoff = Date.now() - DAY_MS * 30
        const sorted = [...buckets.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        sorted.forEach(([key, v], i) => {
          if (i >= 100 || v.updatedAt < cutoff) buckets.delete(key)
        })
      }
      const bucketFor = (sid: string): StatsBucket => {
        let b = buckets.get(sid)
        if (!b) {
          b = emptyBucket()
          buckets.set(sid, b)
          return b
        }
        normalizeDailyBucket(b)
        return b
      }
      const savedPercentOf = (b: StatsBucket): number =>
        b.beforeChars > 0 ? Math.round(((b.beforeChars - b.afterChars) / b.beforeChars) * 100) : 0
      let normalizedOnLoad = false
      try {
        const saved = (await (ctx as any).storage?.get?.("statsBySession")) as Record<string, any> | undefined
        if (saved && typeof saved === "object") {
          for (const [sid, v] of Object.entries(saved)) {
            if (!v || typeof v !== "object") continue
            buckets.set(sid, {
              compressed: Number.isFinite(v.compressed) ? Number(v.compressed) : 0,
              beforeChars: Number.isFinite(v.beforeChars) ? Number(v.beforeChars) : 0,
              afterChars: Number.isFinite(v.afterChars) ? Number(v.afterChars) : 0,
              lastReason: typeof v.lastReason === "string" ? v.lastReason : "",
              updatedAt: Number.isFinite(v.updatedAt) ? Number(v.updatedAt) : 0,
              windowStartAt: Number.isFinite(v.windowStartAt) ? Number(v.windowStartAt) : 0,
              byTool: parseByTool(v.byTool),
            })
          }
        } else {
          // Migrasi sekali dari format kumulatif lama (key "stats").
          const legacy = (await (ctx as any).storage?.get?.("stats")) as Record<string, unknown> | undefined
          if (legacy && typeof legacy === "object" && Number(legacy.compressed) > 0) {
            buckets.set("__default__", {
              compressed: Number(legacy.compressed) || 0,
              beforeChars: Number(legacy.beforeChars) || 0,
              afterChars: Number(legacy.afterChars) || 0,
              lastReason: typeof legacy.lastReason === "string" ? legacy.lastReason : "",
              // `now`, bukan 0: pruneBuckets() di bawah langsung menghapus
              // bucket berumur >30 hari / updatedAt=0 sebelum sempat dibaca.
              updatedAt: Date.now(),
              windowStartAt: Date.now(),
              byTool: {},
            })
          }
        }
        // Bersihkan key legacy: bila statsBySession sudah ada, migrasi di
        // atas tidak pernah membaca "stats" — key itu yatim selamanya
        // (terverifikasi live: 53 kompresi kumulatif tertinggal).
        try {
          await (ctx as any).storage?.remove?.("stats")
        } catch {}
        // Jangkar + reset harian saat muat: bucket lama tanpa
        // `windowStartAt` dijangkarkan ke updatedAt terakhirnya, dan
        // yang jendelanya sudah lewat 24 jam dinolkan — counter sesi
        // tidak bangkit lagi dari storage dengan angka kemarin.
        for (const b of buckets.values()) {
          if (normalizeDailyBucket(b)) normalizedOnLoad = true
        }
        pruneBuckets()
        let best = ""
        let bestAt = -1
        for (const [sid, b] of buckets) {
          if (b.updatedAt > bestAt) {
            bestAt = b.updatedAt
            best = sid
          }
        }
        if (best) lastSessionId = best
      } catch {}
      // Merge-before-persist: menulis snapshot in-memory mentah-mentah
      // menimpa bucket sesi lain yang ditulis closure/proses lain
      // (teramati live: bucket ChronosPrem kembali 0 selagi outputnya
      // terkompresi). Baca KV terbaru, pilih yang lebih baru per sesi
      // ((windowStartAt, updatedAt, compressed) — jendela lebih baru
      // berarti reset harian yang lebih baru), perbarui memori,
      // baru tulis gabungannya. Antar-proses jendela balapan
      // baca-tulis menyusut jadi sesaat — storage SDK tidak punya CAS.
      const persistStats = () => {
        statsPersistChain = statsPersistChain.then(async () => {
          try {
            const fresh = (await (ctx as any).storage?.get?.("statsBySession")) as Record<string, any> | undefined
            if (fresh && typeof fresh === "object") {
              for (const [sid, v] of Object.entries(fresh)) {
                if (!v || typeof v !== "object") continue
                const incoming: StatsBucket = {
                  compressed: Number.isFinite(v.compressed) ? Number(v.compressed) : 0,
                  beforeChars: Number.isFinite(v.beforeChars) ? Number(v.beforeChars) : 0,
                  afterChars: Number.isFinite(v.afterChars) ? Number(v.afterChars) : 0,
                  lastReason: typeof v.lastReason === "string" ? v.lastReason : "",
                  updatedAt: Number.isFinite(v.updatedAt) ? Number(v.updatedAt) : 0,
                  windowStartAt: Number.isFinite(v.windowStartAt) ? Number(v.windowStartAt) : 0,
                  byTool: parseByTool(v.byTool),
                }
                const mine = buckets.get(sid)
                const newer =
                  !mine ||
                  incoming.windowStartAt > mine.windowStartAt ||
                  (incoming.windowStartAt === mine.windowStartAt &&
                    (incoming.updatedAt > mine.updatedAt ||
                      (incoming.updatedAt === mine.updatedAt && incoming.compressed > mine.compressed)))
                if (newer) buckets.set(sid, incoming)
              }
            }
            pruneBuckets()
            await (ctx as any).storage?.set?.("statsBySession", Object.fromEntries(buckets))
          } catch {}
        })
      }
      // Satu titik pencatatan kompresi: total bucket + per-tool
      // (counter inkremental, terbatasi MAX_TOOL_STATS per sesi).
      const recordCompression = (sid: string, tool: string, res: CompressResult): StatsBucket => {
        const bucket = bucketFor(sid)
        lastBucketId = sid
        bucket.compressed++
        bucket.beforeChars += res.beforeChars
        bucket.afterChars += res.afterChars
        bucket.lastReason = res.reason
        const t = bucket.byTool[tool] ?? { count: 0, beforeChars: 0, afterChars: 0 }
        t.count++
        t.beforeChars += res.beforeChars
        t.afterChars += res.afterChars
        bucket.byTool[tool] = t
        if (Object.keys(bucket.byTool).length > MAX_TOOL_STATS) bucket.byTool = pruneToolMap(bucket.byTool)
        bucket.updatedAt = Date.now()
        persistStats()
        return bucket
      }
      // Persistensikan hasil normalisasi saat muat (jangkar/reset harian)
      // supaya storage tidak menyimpan bentuk bucket lama selamanya.
      if (normalizedOnLoad) persistStats()
      type OtfRegistration = {
        events: { emit: (name: "updated", data: Readonly<Record<string, unknown>>) => Promise<void> }
      }
      let registration: OtfRegistration | undefined
      // Bucket sesi mana yang barusan berubah, supaya payload event bisa
      // membawa sessionID dan TUI tidak menumpang sesi lain.
      let lastBucketId = lastSessionId
      try {
        if (typeof ctx.rpc?.register === "function") {
          registration = await ctx.rpc.register(OtfRpc, {
            stats: async (input: any) => {
              const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : lastSessionId
              const stored = buckets.get(sid)
              // Baca tidak boleh mengembalikan angka jendela kemarin:
              // normalkan dulu (reset harian), persist bila berubah.
              const b = stored ? (normalizeDailyBucket(stored) ? (persistStats(), stored) : stored) : emptyBucket()
              const out: OtfStats = {
                enabled: options.enabled,
                mode: options.mode,
                compressed: b.compressed,
                beforeChars: b.beforeChars,
                afterChars: b.afterChars,
                savedPercent: savedPercentOf(b),
                lastReason: b.lastReason,
                sessionID: sid,
                byTool: topToolsOf(b),
              }
              return out
            },
          })
        }
      } catch (err) {
        console.error("[otf] pendaftaran RPC dilewati karena error:", err)
      }
      const notifyStats = (b: StatsBucket) => {
        void registration?.events
          ?.emit("updated", { compressed: b.compressed, savedPercent: savedPercentOf(b), sessionID: lastBucketId })
          ?.catch(() => {})
      }

      if (!options.enabled) return

      // Dedupe output identik dalam sesi yang sama: panggilan yang sama
      // persis tidak dikirim ulang ke konteks. Logic-nya bersama jalur V1
      // lewat applySessionDedupe (OTF-10), dengan cache per sessionID dan
      // evict-on-hit one-shot (OTF-1: sesi anak tidak tertelan sesi induk,
      // re-run sadar sesudah hit mendapat output penuh lagi).
      const seenOutputs: SessionDedupeCache = new Map()
      // Fail-open (OTF-2): cache dedupe hanya aman bila dibersihkan saat
      // compaction. Kalau registrasi hook-nya gagal, matikan dedupe
      // sekalian dan log — jangan diam-diam membiarkannya tak terlindungi.
      let dedupeEnabled = true
      if (typeof ctx.session?.hook === "function") {
        try {
          await ctx.session.hook("compaction", () => seenOutputs.clear())
        } catch (err) {
          dedupeEnabled = false
          console.error("[otf] registrasi hook compaction gagal — dedupe sesi dinonaktifkan (fail-open):", err)
        }
      } else {
        dedupeEnabled = false
        console.error("[otf] ctx.session.hook tidak tersedia — dedupe sesi dinonaktifkan (fail-open)")
      }
      // Tool `execute` (Code Mode) dikecualikan dari dedupe sesi: hasilnya
      // JSON query terstruktur yang dipolling agent — marker "output
      // identik" di sana menyembunyikan data baru di balik notice
      // (bug tercatat harness-tool-bugs-2026-12). Dedupe tetap aktif
      // untuk shell/grep/glob dan jalur historis tool lain.
      const dedupe = (sessionID: unknown, command: string, text: string, res: CompressResult, toolName?: string): CompressResult =>
        toolName === "execute"
          ? res
          : applySessionDedupe(seenOutputs, typeof sessionID === "string" ? sessionID : String(sessionID ?? ""), command, text, res, {
              minBytes: options.minBytes,
              minLines: options.minLines,
              enabled: dedupeEnabled,
            })

      // Jalur kedua (jaring pengaman historis): SDK 2.6.4 tidak punya
      // `messages.transform`, jadi dipakai hook `context` yang ada.
      // Tool-result lama di riwayat yang belum terkompresi (tanpa
      // penanda `[otf`) ditekan tepat sebelum request berikutnya —
      // menutup output penuh yang tercatat SEBELUM plugin terpasang
      // atau sebelum jalur execute.after sempat menyentuhnya.
      // Kontrak keras: hanya part teks murni, hanya tool yang cocok
      // `matchTool`, hanya bila lewat ambang kandidat, hanya yang
      // BUKAN hasil terakhir (hasil terbaru adalah wilayah
      // execute.after), dan idempotent (yang sudah punya `[otf`
      // dilewati). Kegagalan di sini tidak menggagalkan request.
      const compressHistoricalToolResults = (messages: unknown, sid: string): void => {
        if (!Array.isArray(messages)) return
        type Part = { type?: unknown; name?: unknown; result?: any }
        type Msg = { role?: unknown; content?: Part[] }
        // Indeks tool-result TERAKHIR di riwayat: tidak disentuh.
        let lastToolIdx = -1
        let lastPartIdx = -1
        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i] as Msg
          if (msg?.role !== "tool" || !Array.isArray(msg.content)) continue
          for (let j = 0; j < msg.content.length; j++) {
            if (msg.content[j]?.type === "tool-result") {
              lastToolIdx = i
              lastPartIdx = j
            }
          }
        }
        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i] as Msg
          if (msg?.role !== "tool" || !Array.isArray(msg.content)) continue
          for (let j = 0; j < msg.content.length; j++) {
            if (i === lastToolIdx && j === lastPartIdx) continue
            const part = msg.content[j] as Part
            if (part?.type !== "tool-result") continue
            const tool = typeof part.name === "string" ? part.name : ""
            if (!tool || !matchTool(tool, options.tools)) continue
            const result = part.result as { type?: unknown; value?: unknown } | undefined
            if (!result || result.type === "error") continue
            let text: string | undefined
            let setText: ((next: string) => void) | undefined
            if (result.type === "text" && typeof result.value === "string") {
              text = result.value
              setText = (next: string) => {
                part.result = { ...(result as object), value: next }
              }
            } else if (result.type === "json") {
              // Nilai JSON dari host: serialisasikan hanya untuk
              // mengukur/mengompresi; hasil tetap JSON, bukan teks.
              try {
                const serialized = JSON.stringify(result.value)
                if (typeof serialized === "string") {
                  text = serialized
                  setText = (next: string) => {
                    try {
                      part.result = { ...(result as object), value: JSON.parse(next) }
                    } catch {}
                  }
                }
              } catch {}
            } else if (result.type === "content" && Array.isArray(result.value)) {
              const parts = result.value as Array<{ type?: unknown; text?: unknown }>
              const texts = parts.filter(
                (p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string",
              )
              if (texts.length > 0 && texts.length === parts.length) {
                text = texts.map((p) => p.text).join("\n")
                setText = (next: string) => {
                  part.result = {
                    ...(result as object),
                    value: [{ type: "text", text: next }],
                  }
                }
              }
            }
            if (text === undefined || !setText) continue
            if (text.includes("[otf")) continue
            const lineCount = text.split("\n").length
            const isCandidate = lineCount >= options.minLines || text.length >= options.minBytes
            if (!isCandidate) continue
            try {
              let res =
                tool === "grep"
                  ? compressGrepOutput(text, ctx.options as Record<string, unknown>)
                  : tool === "glob"
                    ? compressGlobOutput(text, ctx.options as Record<string, unknown>)
                    : isSoftTool(tool)
                      ? compressShellOutput(tool, text, softOptions(ctx.options as Record<string, unknown>), "completed")
                      : compressShellOutput(tool, text, ctx.options as Record<string, unknown>, "completed")
              res = dedupe(sid, tool, text, res, tool)
              if (!res.changed) continue
              let refId: string | undefined
              let refLines: number | undefined
              if (options.keepFullOutput) {
                try {
                  const stored = storeFullOutput(sid, text)
                  if (stored) {
                    refId = stored.id
                    refLines = stored.lines
                  }
                } catch {}
              }
              const withRef = refId
                ? `${res.output}\n[otf-ref:${refId}] output penuh ${refLines ?? res.beforeLines} baris tersimpan lokal — ambil jendela barisnya dengan otf_fetch {id:"${refId}", fromLine} bila perlu`
                : res.output
              setText(withRef)
              recordCompression(sid, tool, res)
            } catch {}
          }
        }
      }
      if (typeof ctx.session?.hook === "function") {
        try {
          await ctx.session.hook("context", (event: any) => {
            const sid = typeof event?.sessionID === "string" && event.sessionID ? event.sessionID : "__default__"
            lastSessionId = sid
            try {
              compressHistoricalToolResults(event?.messages, sid)
            } catch {}
          })
        } catch (err) {
          console.error("[otf] pendaftaran hook context (jalur historis) dilewati:", err)
        }
      }

      await ctx.tool.hook("execute.before", (event) => {
        if (!matchTool(event.tool, options.tools)) return
        remember(event.id, extractCommand(event.input) || event.tool)
      })

      await ctx.tool.hook("execute.after", (event) => {
        // `||` bukan `??` (OTF-10): extractCommand mengembalikan "" bila
        // tak ada command, dan "" lolos dari `??` — fallback ke nama tool
        // jadi tak pernah tercapai dengan ??.
        const command = take(event.id) || extractCommand(event.input) || event.tool
        try {
          if (event.status !== "completed") return
          if (!matchTool(event.tool, options.tools)) return
          if (!command) return
          const sid = typeof event.sessionID === "string" && event.sessionID ? event.sessionID : "__default__"
          lastSessionId = sid

          const text = readResultText(event.result)
          if (text === undefined) return

          let res =
            event.tool === "grep"
              ? compressGrepOutput(text, ctx.options as Record<string, unknown>)
              : event.tool === "glob"
                ? compressGlobOutput(text, ctx.options as Record<string, unknown>)
                : isSoftTool(event.tool)
                  ? // Tool plugin/web: hanya minify+dedupe+cleanup, isi tengah tidak dibuang.
                    compressShellOutput(command, text, softOptions(ctx.options as Record<string, unknown>), "completed")
                  : compressShellOutput(command, text, ctx.options as Record<string, unknown>, "completed")
          res = dedupe(event.sessionID, command, text, res, event.tool)
          // Nudge disiplin adalah jalur independen dari kompresi: pola
          // shell tak-tertib ditandai walau outputnya tidak berubah.
          const repeatNudge = event.tool === "shell" ? repeatGuard.note(repeatKeyFor(sid, command, workdirOf(event.input))) : null
          const nudge = event.tool === "shell" ? (disciplineNudge(command) ?? repeatNudge) : null
          if (!res.changed) {
            if (nudge) event.result = withResultText(event.result, `${text.replace(/\n*$/, "\n")}${nudge}`)
            return
          }

          // Simpan output penuh SEBELUM kompresi untuk ditarik ulang
          // eksplisit via otf_fetch — tidak pernah didorong ke konteks
          // otomatis. Pointer-nya ditempel di footer hasil (1 baris).
          let refId: string | undefined
          let refLines: number | undefined
          if (options.keepFullOutput) {
            try {
              const stored = storeFullOutput(sid, text)
              if (stored) {
                refId = stored.id
                refLines = stored.lines
              }
            } catch {}
          }

          const bucket = recordCompression(sid, event.tool, res)
          notifyStats(bucket)

          const nearLimit = options.maxLines > 0 && res.afterLines >= Math.ceil(options.maxLines * 0.9)
          const warnLine = nearLimit
            ? `\n△ mendekati batas output (${res.afterLines}/${options.maxLines} baris) — ambil jendela selebihnya via otf_fetch bila perlu`
            : ""
          const withRef = refId
            ? `${res.output}${warnLine}${nudge ? `\n${nudge}` : ""}\n[otf-ref:${refId}] output penuh ${refLines ?? res.beforeLines} baris tersimpan lokal — ambil jendela barisnya dengan otf_fetch {id:"${refId}", fromLine} bila perlu`
            : `${res.output}${warnLine}${nudge ? `\n${nudge}` : ""}`
          const next = withResultText(event.result, withRef)
          const prevMeta =
            event.result && typeof event.result === "object" && "metadata" in event.result
              ? ((event.result as { metadata?: Record<string, unknown> }).metadata ?? {})
              : {}
          next.metadata = {
            ...prevMeta,
            otf: {
              reason: res.reason,
              beforeChars: res.beforeChars,
              afterChars: res.afterChars,
              savedPercent: res.savedPercent,
              beforeTokens: res.beforeTokens,
              afterTokens: res.afterTokens,
              tokenSource: "estimated",
              budgetNearLimit: nearLimit,
              ...(nudge ? { disciplineNudge: true } : {}),
              ...(refId ? { refId, refLines: refLines ?? res.beforeLines } : {}),
            },
          }
          event.result = next as typeof event.result
        } catch (err) {
          // jangan pernah gagalkan tool call hanya karena kompresi gagal
          commandsByCall.delete(String(event.id))
          console.error("[otf] kompresi dilewati karena error:", err)
        }
      })

      // Tool pengambilan-ulang: HANYA mengembalikan jendela baris yang
      // diminta eksplisit. Tanpa panggilan ini, output penuh tidak
      // pernah masuk konteks — hemat token OTF tidak bocor.
      const otfToolResult = (payload: Record<string, unknown>) => ({
        output: payload,
        content: JSON.stringify(payload),
      })
      if (typeof ctx.tool?.transform !== "function") {
        console.error("[otf] ctx.tool.transform tidak tersedia — otf_fetch/otf_resume tidak didaftarkan (kompresi tetap jalan)")
        return
      }
      await ctx.tool.transform((editor: any) => {
        editor.add({
          name: "otf_fetch",
          description:
            "Fetch one window (fromLine, count up to 200 lines / 16K chars) of a full tool output previously compressed by OTF and stored locally under an otf-ref:<id> pointer. Use only when you need that specific slice; omit sessionID for the most recent session.",
          input: {
            type: "object",
            properties: {
              id: { type: "string", description: "Ref id from [otf-ref:<id>] in a compressed footer (or otf_resume listing)" },
              fromLine: { type: "integer", minimum: 1, description: "First line to return, 1-based (default 1)" },
              count: { type: "integer", minimum: 1, maximum: 200, description: "Lines to return (default 50)" },
              sessionID: { type: "string", description: "Owning session (default: most recent active session)" },
            },
            required: ["id"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: { ok: { type: "boolean" }, id: { type: "string" }, error: { type: "string" } },
            required: ["ok"],
            additionalProperties: true,
          },
          options: { namespace: "otf" },
          execute: async (input: any) => {
            const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : lastSessionId
            const id = typeof input?.id === "string" ? input.id.trim() : ""
            if (!id) return otfToolResult({ ok: false, error: "id wajib diisi (dari [otf-ref:<id>])" })
            const fromLine = typeof input?.fromLine === "number" && Number.isFinite(input.fromLine) ? Math.floor(input.fromLine) : 1
            const count = typeof input?.count === "number" && Number.isFinite(input.count) ? Math.floor(input.count) : 50
            const got = fetchWindow(sid, id, fromLine, count)
            if ("error" in got) return otfToolResult({ ok: false, id, error: got.error })
            return otfToolResult({ ok: true, ...got })
          },
        })
        editor.add({
          name: "otf_resume",
          description:
            "List locally stored full outputs for this session (id, bytes, lines, saved time) plus a compact state block under 2,048 chars. Nothing is pushed into context beyond this listing — use otf_fetch windows for content.",
          input: {
            type: "object",
            properties: {
              sessionID: { type: "string", description: "Owning session (default: most recent active session)" },
              limit: { type: "integer", minimum: 1, maximum: 100, description: "Max entries to list (default 20)" },
            },
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: { ok: { type: "boolean" }, sessionID: { type: "string" }, stored: { type: "number" }, error: { type: "string" } },
            required: ["ok"],
            additionalProperties: true,
          },
          options: { namespace: "otf" },
          execute: async (input: any) => {
            const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : lastSessionId
            const limit = typeof input?.limit === "number" && Number.isFinite(input.limit) ? Math.floor(input.limit) : 20
            const entries = listStoredOutputs(sid, limit)
            const lines = entries.map((e) => `${e.id} (${e.bytes} B, ${e.lines} baris, ${e.mtime})`)
            const stateBlock = [`<otf_state session="${sid}" stored="${entries.length}">`, ...lines.slice(0, 20)].join("\n").slice(0, 2048)
            const b = buckets.get(sid)
            // Lalu usage tercatat (fail-open): laporan token/cost dari opencode.db
            // read-only sebagai field `usage`; gagal apa pun hanya mengisi
            // `usageError` dan tidak pernah menggagalkan resume.
            let usage: unknown
            let usageError: string | undefined
            try {
              const r = await runUsageReport(resolveOtfDbPath(undefined, process.cwd()), sid, 15000)
              if (r.ok && r.data) {
                usage = { report: formatUsageReport(sid, r.data), aggregate: r.data.aggregate, perModel: r.data.perModel }
              } else {
                usageError = r.error ?? "usage tidak tersedia"
              }
            } catch (err) {
              usageError = err instanceof Error ? err.message : String(err)
            }
            return otfToolResult({
              ok: true,
              sessionID: sid,
              stored: entries.length,
              entries,
              stateBlock,
              byTool: b ? topToolsOf(b) : [],
              ...(usage !== undefined ? { usage } : { usageError: usageError ?? "usage tidak tersedia" }),
            })
          },
        })
        editor.add({
          name: "otf_search",
          description:
            "Search this session's locally stored full tool outputs (case-insensitive substring) and return only matching ref ids, line numbers, and short snippets. Bounded: newest 100 stored files, 8 MB read budget, at most 20 matches. Use otf_fetch on a returned id for the full window around a match; omit sessionID for the most recent session.",
          input: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1, description: "Keyword/phrase to find in stored outputs" },
              limit: { type: "integer", minimum: 1, maximum: 20, description: "Max matches to return (default 10)" },
              sessionID: { type: "string", description: "Owning session (default: most recent active session)" },
            },
            required: ["query"],
            additionalProperties: false,
          },
          output: {
            type: "object",
            properties: { ok: { type: "boolean" }, sessionID: { type: "string" }, query: { type: "string" }, error: { type: "string" } },
            required: ["ok"],
            additionalProperties: true,
          },
          options: { namespace: "otf" },
          execute: async (input: any) => {
            const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : lastSessionId
            const query = typeof input?.query === "string" ? input.query.trim() : ""
            if (!query) return otfToolResult({ ok: false, error: "query wajib diisi" })
            const limit = typeof input?.limit === "number" && Number.isFinite(input.limit) ? Math.floor(input.limit) : 10
            const got = searchStoredOutputs(sid, query, limit)
            return otfToolResult({ ok: true, sessionID: sid, query, ...got })
          },
        })
      })
    },
  }),

  // Dukungan OpenCode V1 dari entrypoint yang sama (V2 mengabaikan `server()`).
  async server() {
    // V1 (OTF-2): shim ini hanya mendaftarkan tool.execute.before/after —
    // tidak ada hook compaction yang bisa diandalkan untuk membersihkan
    // cache dedupe, jadi dedupe SENGAJA dimatikan di V1 (fail-open lewat
    // helper yang sama, OTF-10). Tanpa pembersihan pasca-compaction,
    // penanda dedupe bisa menunjuk output yang sudah tidak ada di konteks.
    // Kompresi biasa tetap berjalan; ambangnya dari resolveOptions,
    // bukan angka hardcoded lokal seperti sebelumnya.
    const seenOutputs: SessionDedupeCache = new Map()
    const defaults = resolveOptions({})
    const hooks: Record<string, (input: any, output: any) => Promise<void>> = {
      "tool.execute.before": async (input: any, output: any) => {
        remember(input?.callID ?? input?.id, extractCommand(output?.args ?? input?.args) || input?.tool || "shell")
      },
      "tool.execute.after": async (input: any, output: any) => {
        // `||` bukan `??`: extractCommand bisa "" dan itu lolos dari ?? (OTF-10).
        const command = take(input?.callID ?? input?.id) || extractCommand(output?.args) || input?.tool
        try {
          if (!command || typeof output?.output !== "string") return
          const toolName = typeof input?.tool === "string" ? input.tool : ""
          // Blocklist keras berlaku juga di V1: read/edit/write tidak pernah dikompresi.
          if (HARD_BLOCKED_TOOLS.has(toolName)) return
          let res =
            toolName === "grep"
              ? compressGrepOutput(output.output, {})
              : toolName === "glob"
                ? compressGlobOutput(output.output, {})
                : isSoftTool(toolName)
                  ? compressShellOutput(command, output.output, softOptions({}), "completed")
                  : compressShellOutput(command, output.output, {}, "completed")
          res = applySessionDedupe(
            seenOutputs,
            typeof input?.sessionID === "string" ? input.sessionID : "",
            command,
            output.output,
            res,
            { minBytes: defaults.minBytes, minLines: defaults.minLines, enabled: false },
          )
          const repeatNudgeV1 =
            toolName === "shell"
              ? repeatGuard.note(repeatKeyFor(typeof input?.sessionID === "string" ? input.sessionID : "", command, workdirOf(output?.args) || workdirOf(input)))
              : null
          const nudgeOf = (specific: string | null) => (toolName === "shell" ? (specific ?? repeatNudgeV1) : null)
          if (!res.changed) {
            const nudgeV1 = nudgeOf(disciplineNudge(command))
            if (nudgeV1) output.output = `${output.output.replace(/\n*$/, "\n")}${nudgeV1}`
            return
          }
          const nearLimitV1 = defaults.maxLines > 0 && res.afterLines >= Math.ceil(defaults.maxLines * 0.9)
          const nudgeLineV1 = nudgeOf(disciplineNudge(command))
          output.output = `${res.output}${nearLimitV1 ? `\n△ mendekati batas output (${res.afterLines}/${defaults.maxLines} baris) — output terpotong; persempit perintah/filter bila perlu` : ""}${nudgeLineV1 ? `\n${nudgeLineV1}` : ""}`
          output.metadata = {
            ...(output.metadata ?? {}),
            otf: {
              reason: res.reason,
              beforeChars: res.beforeChars,
              afterChars: res.afterChars,
              savedPercent: res.savedPercent,
              beforeTokens: res.beforeTokens,
              afterTokens: res.afterTokens,
              tokenSource: "estimated",
              budgetNearLimit: nearLimitV1,
              ...(nudgeLineV1 ? { disciplineNudge: true } : {}),
            },
          }
        } catch (err) {
          console.error("[otf] kompresi dilewati karena error:", err)
        }
      },
    }
    return hooks
  },
}
