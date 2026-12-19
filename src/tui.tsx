import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { resolveOptions } from "./filters.ts"
import { OtfRpc, type OtfStats } from "./rpc.ts"

// Bagian TUI OTF: penanda terlihat bahwa plugin berjalan. Tanpa ini OTF hanya
// meninggalkan catatan di dalam output tool (footer [otf] hemat ...) yang
// mudah terlewat. Di sini status ditampilkan persisten di footer prompt dan
// footer layar awal, plus toast saat TUI dimuat dan perintah /otf untuk detail.
export default Plugin.define({
  id: "otf.tui",
  async setup(context) {
    const local = resolveOptions(context.options as Record<string, unknown>)
    const [stats, setStats] = createSignal<OtfStats>({
      enabled: local.enabled,
      mode: local.mode,
      compressed: 0,
      beforeChars: 0,
      afterChars: 0,
      savedPercent: 0,
      lastReason: "",
    })

    // Label footer sengaja sesingkat mungkin — cukup `otf • safe` sebagai
    // penanda aktif. Detail hemat ada di perintah /otf dan footer per output.
    const label = () => {
      const s = stats()
      if (!s.enabled) return "otf • off"
      return s.compressed > 0 ? `otf • ${s.mode} (${s.compressed})` : `otf • ${s.mode}`
    }

    const client = context.client.rpc(OtfRpc)
    // Statistik RPC ter-scope per location di server: tanpa location, server
    // menjawab bucket default yang selalu kosong. Location yang terikat dari
    // klien host terbukti malformed di jalur ini (log server: HTTP 400
    // `Expected object at ["location"]` pada POST /api/rpc/otf/stats), jadi
    // location proyek dikirim eksplisit per panggilan — generated client
    // menserialisasinya sebagai ?location[directory]=... yang diterima
    // server. Kegagalan dicatat untuk toast /otf, bukan ditelan senyap.
    // Bentuk location dari host tidak stabil antar versi core (objek
    // LocationRef di 2.6.4, bisa string direktori di versi lain) —
    // server menolak bentuk string (400 di query location). Normalisasi
    // selalu ke {directory} agar generated client menserialisasinya
    // sebagai ?location[directory]=... yang diterima server.
    const normalizeLoc = (v: unknown): { directory: string } | undefined => {
      if (typeof v === "string" && v.trim()) return { directory: v }
      if (v && typeof v === "object") {
        const d = (v as { directory?: unknown }).directory
        if (typeof d === "string" && d.trim()) return { directory: d }
      }
      return undefined
    }
    const loc = ((): { directory: string } | undefined => {
      try {
        return normalizeLoc(context.location) ?? normalizeLoc(context.data.location.default())
      } catch {
        return normalizeLoc(context.location)
      }
    })()
    let connected = false
    let lastError = ""
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      const attempts: Array<() => Promise<unknown>> = [
        () => client.stats({}, { location: loc } as never),
        () => client.stats({}),
      ]
      // Core baru tidak lagi menunggu registrasi plugin sebelum menjawab
      // RPC: panggilan pertama bisa balapan dengan registrasi handler.
      // Ulangi beberapa kali dengan jeda singkat sebelum menyerah.
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < attempts.length; i++) {
          try {
            // Output RPC berbasis JSON Schema bertipe `unknown` di TS; bentuknya
            // sudah dijamin skema OtfRpc, jadi dipersempit ke OtfStats.
            const data = (await attempts[i]()) as OtfStats
            // Fallback tanpa location membaca bucket default yang kosong —
            // jangan sampai itu menimpa angka hidup dari payload event.
            if (!(i > 0 && data.compressed === 0 && stats().compressed > 0)) {
              setStats(data)
            }
            connected = true
            lastError = ""
            if (retryTimer) {
              clearTimeout(retryTimer)
              retryTimer = undefined
            }
            return
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err)
          }
        }
        if (round < 2) await new Promise((r) => setTimeout(r, 700))
      }
      connected = false
      // Registrasi handler bisa lebih lambat dari jendela percobaan di
      // atas (device sibuk): jadwalkan ulang sampai tersambung, supaya
      // detail tidak hilang permanen hanya karena kalah balapan start.
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          void refresh()
        }, 1500)
      }
    }
    void refresh()

    const unsubscribe = client.events.on("updated", (event) => {
      // Payload event membawa angka terbaru — pakai langsung sebagai sinyal
      // hidup, lalu refresh untuk field lengkapnya (beforeChars/lastReason).
      const data = event.data
      if (Number.isFinite(data.compressed) && Number.isFinite(data.savedPercent)) {
        setStats((s) => ({
          ...s,
          compressed: data.compressed as number,
          savedPercent: data.savedPercent as number,
        }))
        connected = true
        lastError = ""
      }
      void refresh()
    })

    const stopHome = context.ui.slot({
      append: "home.footer.status",
      render: () => <text fg={context.theme.text.base}>{label()}</text>,
    })
    const stopPrompt = context.ui.slot({
      append: "prompt.footer.status",
      render: () => <text fg={context.theme.text.base}>{label()}</text>,
    })

    context.ui.toast.show({
      message: local.enabled
        ? "OTF aktif — output shell yang terlalu panjang akan dikompresi sebelum masuk konteks"
        : "OTF nonaktif (enabled=false)",
      variant: local.enabled ? "success" : "info",
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "otf.status",
          title: "OTF: tampilkan statistik kompresi",
          group: "OTF",
          palette: true,
          slash: { name: "otf" },
          run: async () => {
            await refresh()
            const s = stats()
            context.ui.toast.show({
              message: !s.enabled
                ? "OTF nonaktif (enabled=false)"
                : !connected
                  ? `OTF aktif (mode ${s.mode}) — RPC statistik tidak terhubung${lastError ? `: ${lastError}` : ""}. Kompresi tetap berjalan; hemat per output ada di footer [otf].`
                  : s.compressed > 0
                    ? `OTF: ${s.compressed} output dikompresi, hemat ${s.savedPercent}% (${s.beforeChars}→${s.afterChars} char, terakhir: ${s.lastReason || "-"})`
                    : "OTF aktif — belum ada output yang dikompresi sesi ini",
              variant: "info",
            })
          },
        },
      ],
    }))

    return () => {
      if (retryTimer) clearTimeout(retryTimer)
      unsubscribe()
      stopHome()
      stopPrompt()
    }
  },
})
