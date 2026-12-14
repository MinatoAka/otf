import { Plugin } from "@opencode/plugin"
import {
  compressGlobOutput,
  compressGrepOutput,
  compressShellOutput,
  dedupeMarker,
  estimateTokens,
  extractCommand,
  outputFingerprint,
  resolveOptions,
  type CompressResult,
} from "./filters.ts"
import { OtfRpc, type OtfStats } from "./rpc.ts"

// OTF (OpenCode Token Filter): plugin yang memangkas output terlalu panjang sebelum masuk konteks LLM.
// Implementasi native TypeScript: tidak ada binary eksternal dan tidak ada
// command yang di-rewrite — output tool `shell`
// dikompresi setelah eksekusi (execute.after), error selalu dipertahankan.

const commandsByCall = new Map<string, string>()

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
      const stats: OtfStats = {
        enabled: options.enabled,
        mode: options.mode,
        compressed: 0,
        beforeChars: 0,
        afterChars: 0,
        savedPercent: 0,
        lastReason: "",
      }
      type OtfRegistration = {
        events: { emit: (name: "updated", data: Readonly<Record<string, unknown>>) => Promise<void> }
      }
      let registration: OtfRegistration | undefined
      try {
        if (typeof ctx.rpc?.register === "function") {
          registration = await ctx.rpc.register(OtfRpc, {
            stats: async () => ({ ...stats }),
          })
        }
      } catch (err) {
        console.error("[otf] pendaftaran RPC dilewati karena error:", err)
      }
      const notifyStats = () => {
        void registration?.events
          ?.emit("updated", { compressed: stats.compressed, savedPercent: stats.savedPercent })
          ?.catch(() => {})
      }

      if (!options.enabled) return

      // Dedupe output identik dalam satu sesi: panggilan yang sama
      // persis tidak dikirim ulang ke konteks. Cache dibersihkan saat
      // compaction, karena output lama mungkin sudah tidak ada di konteks.
      const seenOutputs = new Map<string, { command: string }>()
      const dedupe = (command: string, text: string, res: CompressResult): CompressResult => {
        const candidate = text.length >= options.minBytes || text.split("\n").length >= options.minLines
        if (!candidate) return res
        const fp = outputFingerprint(text)
        const prev = seenOutputs.get(fp)
        if (prev) {
          seenOutputs.delete(fp)
          seenOutputs.set(fp, prev)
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
        seenOutputs.set(fp, { command })
        if (seenOutputs.size > 50) {
          const oldest = seenOutputs.keys().next().value
          if (oldest) seenOutputs.delete(oldest)
        }
        return res
      }
      try {
        if (typeof ctx.session?.hook === "function") {
          await ctx.session.hook("compaction", () => seenOutputs.clear())
        }
      } catch {}

      await ctx.tool.hook("execute.before", (event) => {
        if (!options.tools.includes(event.tool)) return
        remember(event.id, extractCommand(event.input) || event.tool)
      })

      await ctx.tool.hook("execute.after", (event) => {
        const command = take(event.id) ?? extractCommand(event.input)
        try {
          if (event.status !== "completed") return
          if (!options.tools.includes(event.tool)) return
          if (!command) return

          const text = readResultText(event.result)
          if (text === undefined) return

          let res =
            event.tool === "grep"
              ? compressGrepOutput(text, ctx.options as Record<string, unknown>)
              : event.tool === "glob"
                ? compressGlobOutput(text, ctx.options as Record<string, unknown>)
                : compressShellOutput(command, text, ctx.options as Record<string, unknown>, "completed")
          res = dedupe(command, text, res)
          if (!res.changed) return

          stats.compressed++
          stats.beforeChars += res.beforeChars
          stats.afterChars += res.afterChars
          stats.savedPercent =
            stats.beforeChars > 0
              ? Math.round(((stats.beforeChars - stats.afterChars) / stats.beforeChars) * 100)
              : 0
          stats.lastReason = res.reason
          notifyStats()

          const next = withResultText(event.result, res.output)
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
            },
          }
          event.result = next as typeof event.result
        } catch (err) {
          // jangan pernah gagalkan tool call hanya karena kompresi gagal
          commandsByCall.delete(String(event.id))
          console.error("[otf] kompresi dilewati karena error:", err)
        }
      })
    },
  }),

  // Dukungan OpenCode V1 dari entrypoint yang sama (V2 mengabaikan `server()`).
  async server() {
    const seenOutputs = new Map<string, { command: string }>()
    const hooks: Record<string, (input: any, output: any) => Promise<void>> = {
      "tool.execute.before": async (input: any, output: any) => {
        remember(input?.callID ?? input?.id, extractCommand(output?.args ?? input?.args) || input?.tool || "shell")
      },
      "tool.execute.after": async (input: any, output: any) => {
        const command = take(input?.callID ?? input?.id) ?? extractCommand(output?.args) ?? input?.tool
        try {
          if (!command || typeof output?.output !== "string") return
          const toolName = typeof input?.tool === "string" ? input.tool : ""
          let res =
            toolName === "grep"
              ? compressGrepOutput(output.output, {})
              : toolName === "glob"
                ? compressGlobOutput(output.output, {})
                : compressShellOutput(command, output.output, {}, "completed")
          const text = output.output
          const candidate = text.length >= 1200 || text.split("\n").length >= 25
          if (candidate) {
            const fp = outputFingerprint(text)
            const prev = seenOutputs.get(fp)
            if (prev) {
              const marker = dedupeMarker(prev.command, text.length, text.split("\n").length, fp)
              res = {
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
              seenOutputs.delete(fp)
              seenOutputs.set(fp, prev)
            } else {
              seenOutputs.set(fp, { command })
              if (seenOutputs.size > 50) {
                const oldest = seenOutputs.keys().next().value
                if (oldest) seenOutputs.delete(oldest)
              }
            }
          }
          if (!res.changed) return
          output.output = res.output
          output.metadata = {
            ...(output.metadata ?? {}),
            otf: {
              reason: res.reason,
              beforeChars: res.beforeChars,
              afterChars: res.afterChars,
              savedPercent: res.savedPercent,
              beforeTokens: res.beforeTokens,
              afterTokens: res.afterTokens,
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
