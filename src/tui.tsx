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
      return `otf • ${s.mode}`
    }

    const client = context.client.rpc(OtfRpc)
    const refresh = async () => {
      try {
        // Output RPC berbasis JSON Schema bertipe `unknown` di TS; bentuknya
        // sudah dijamin skema OtfRpc, jadi dipersempit ke OtfStats.
        setStats((await client.stats({})) as OtfStats)
      } catch {
        // Server belum siap / RPC belum terdaftar: label lokal tetap ditampilkan.
      }
    }
    void refresh()

    const unsubscribe = client.events.on("updated", () => {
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
              message: s.enabled
                ? s.compressed > 0
                  ? `OTF: ${s.compressed} output dikompresi, hemat ${s.savedPercent}% (${s.beforeChars}→${s.afterChars} char, terakhir: ${s.lastReason || "-"})`
                  : "OTF aktif — belum ada output yang dikompresi sesi ini"
                : "OTF nonaktif (enabled=false)",
              variant: "info",
            })
          },
        },
      ],
    }))

    return () => {
      unsubscribe()
      stopHome()
      stopPrompt()
    }
  },
})
