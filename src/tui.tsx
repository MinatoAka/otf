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
      sessionID: "",
    })

    // Label footer sengaja sesingkat mungkin — cukup `● otf • safe 17%`
    // sebagai penanda aktif (glif status + kata mode + persentase hemat,
    // tidak warna saja). Detail lengkap ada di toast/perintah /otf dan
    // footer per output.
    const label = () => {
      const s = stats()
      if (!s.enabled) return "○ otf • off"
      return s.compressed > 0 ? `● otf • ${s.mode} ${Math.round(s.savedPercent)}%` : `● otf • ${s.mode}`
    }

    // Sesi yang sedang dilihat TUI: dari route host bila bentuknya sesi,
    // fallback ke tab aktif. Dipakai untuk membaca bucket yang benar dan
    // menyaring payload event — tanpa ini footer mengikuti sesi mana pun
    // yang terakhir menulis (angka terasa "tidak reset" antar sesi).
    const viewedSessionId = (): string | undefined => {
      try {
        const route = context.ui.router.current() as { type?: string; sessionID?: string }
        if (route?.type === "session" && typeof route.sessionID === "string" && route.sessionID) return route.sessionID
      } catch {}
      try {
        const tabs = context.ui.tabs.list() as unknown as Array<{ sessionID?: string; active?: boolean }>
        const active = tabs.find((t) => t?.active && typeof t.sessionID === "string" && t.sessionID)
        if (active) return active.sessionID
      } catch {}
      const cur = stats().sessionID
      return cur ? cur : undefined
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
    let everConnected = false
    let lastError = ""
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    // Bukti log (Des 2026, core 2.6.5): POST /api/rpc/otf/stats tercatat
    // 33x400 + 1x500, 0 sukses — attempt ber-location ditolak
    // (`Expected object at ["location"]`) dan attempt tanpa location
    // juga ditolak (`Expected Rpc.Input`). Retry 3 ronde x 2 attempt +
    // retryTimer hanya mengulang penolakan yang sama. Mitigasi: SATU
    // percobaan ber-location per refresh; bila gagal, jangan spam —
    // angka footer tetap hidup dari payload event `updated`, dan
    // refresh berikutnya (event baru / perintah /otf / ganti sesi)
    // mencoba lagi bentuk yang sama tepat satu kali.
    const refresh = async (): Promise<void> => {
      const viewed = viewedSessionId()
      const statsInput = viewed ? { sessionID: viewed } : {}
      try {
        const data = (await client.stats(statsInput, { location: loc } as never)) as OtfStats
        const viewedNow = viewedSessionId()
        const belongs = !data.sessionID || !viewedNow || data.sessionID === viewedNow
        if (belongs) setStats(data)
        connected = true
        everConnected = true
        lastError = ""
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
      } catch (err) {
        connected = false
        lastError = err instanceof Error ? err.message : String(err)
        // Penolakan skema (400) bersifat deterministik untuk bentuk
        // panggilan ini — mengulanginya tidak mengubah hasil. Jadwalkan
        // SATU percobaan ulang jauh ke depan hanya bila belum pernah
        // tersambung sama sekali (handler mungkin belum terdaftar saat
        // start), setelah itu berhenti sampai ada pemicu baru.
        if (!retryTimer && !everConnected) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            void refresh()
          }, 30000)
        }
        if (retryTimer) retryTimer.unref?.()
      }
    }
    void refresh()

    const unsubscribe = client.events.on("updated", (event) => {
      // Payload event membawa angka terbaru sesi yang barusan terkompresi.
      // Hanya terapkan bila sesi itu yang sedang dilihat — event sesi lain
      // tidak boleh menggeser angka footer sesi ini.
      const data = event.data as { compressed?: unknown; savedPercent?: unknown; sessionID?: unknown }
      const sid = typeof data.sessionID === "string" ? data.sessionID : ""
      const viewed = viewedSessionId()
      if (sid && viewed && sid !== viewed) return
      if (Number.isFinite(data.compressed) && Number.isFinite(data.savedPercent)) {
        setStats((s) => ({
          ...s,
          compressed: data.compressed as number,
          savedPercent: data.savedPercent as number,
          ...(sid ? { sessionID: sid } : {}),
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
      // Input slot membawa sessionID footer prompt ini; bila berbeda dari
      // sesi terakhir yang dibaca, refresh bucket sesi itu.
      render: (input: { sessionID?: string }) => {
        const sid = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : undefined
        if (sid && sid !== stats().sessionID) void refresh()
        return <text fg={context.theme.text.base}>{label()}</text>
      },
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
