import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import plugin from "../src/index.ts"

const OTF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// Simulasi context plugin V2 secukupnya: setup hanya memakai ctx.tool.hook.
async function loadPlugin(options: Record<string, unknown> = {}, storageData = new Map<string, unknown>()) {
  const hooks: Record<string, (event: any) => Promise<void> | void> = {}
  const rpcCapture: { handlers?: Record<string, (input: any) => Promise<any>>; emitted: Array<[string, unknown]> } = {
    emitted: [],
  }
  const ctx: any = {
    app: { version: "test" },
    options,
    storage: {
      get: async (k: string) => storageData.get(k),
      set: async (k: string, v: unknown) => {
        storageData.set(k, v)
      },
      remove: async (k: string) => {
        storageData.delete(k)
      },
    },
    tool: {
      hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
      transform: async (cb: any) => {
        const tools = new Map<string, any>()
        cb({
          add: (def: any) => tools.set(def.name, def),
          namespace: (_n: any) => {},
        })
        ;(hooks as any).__tools = tools
        return { dispose: async () => {} }
      },
    },
    session: {
      hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, (input: any) => Promise<any>>) => {
        rpcCapture.handlers = handlers
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              rpcCapture.emitted.push([name, data])
            },
          },
        }
      },
    },
  }
  await (plugin as any).setup(ctx)
  // Non-enumerable agar tidak mengganggu test yang memeriksa Object.keys(hooks).
  Object.defineProperty(hooks, "__rpc", { value: rpcCapture })
  return hooks
}

describe("wiring plugin V2 (mock ctx)", () => {
  test("output shell panjang dikompresi dan metadata lama dipertahankan", async () => {
    const hooks = await loadPlugin()
    assert.equal(typeof hooks["execute.before"], "function")
    assert.equal(typeof hooks["execute.after"], "function")

    const raw = Array.from({ length: 300 }, (_, i) => String(i + 1)).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "call1", input: { command: "seq 1 300" } })

    const event: any = {
      tool: "shell",
      id: "call1",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw, metadata: { exit: 0 } },
    }
    await hooks["execute.after"](event)

    assert.match(event.result.output, /\[otf\] hemat \d+%/ )
    assert.match(event.result.output, /baris dihilangkan/)
    assert.equal(event.result.metadata.exit, 0)
    assert.ok(event.result.metadata.otf.savedPercent > 50)
    assert.ok(event.result.output.length < raw.length)
  })

  test("nudge disiplin menempel walau output kecil tidak terkompresi; command tertib tidak dinudge", async () => {
    const hooks = await loadPlugin()
    await hooks["execute.before"]({ tool: "shell", id: "callN1", input: { command: "cat notes.txt" } })
    const evicted: any = {
      tool: "shell",
      id: "callN1",
      input: { command: "cat notes.txt" },
      status: "completed",
      result: { output: "isi kecil\nbaris kedua\n" },
    }
    await hooks["execute.after"](evicted)
    assert.match(evicted.result.output, /isi kecil/)
    assert.match(evicted.result.output, /△ disiplin: baca file pakai tool read/)

    await hooks["execute.before"]({ tool: "shell", id: "callN2", input: { command: "ls" } })
    const evOk: any = {
      tool: "shell",
      id: "callN2",
      input: { command: "ls" },
      status: "completed",
      result: { output: "satu\n" },
    }
    await hooks["execute.after"](evOk)
    assert.ok(!evOk.result.output.includes("△ disiplin"), JSON.stringify(evOk.result.output))
  })

  test("guard loop: command sama ketiga kalinya dinudge, pertama-kedua tidak", async () => {
    const hooks = await loadPlugin()
    const cmd = "status-palsu-xyz-unique"
    const seen: string[] = []
    for (let i = 1; i <= 3; i++) {
      const id = `callR${i}`
      await hooks["execute.before"]({ tool: "shell", id, input: { command: cmd } })
      const ev: any = {
        tool: "shell",
        id,
        input: { command: cmd },
        status: "completed",
        result: { output: `keluaran ${i}\n` },
      }
      await hooks["execute.after"](ev)
      seen.push(String(ev.result.output))
    }
    assert.ok(!seen[0].includes("diulang 3×"), seen[0])
    assert.ok(!seen[1].includes("diulang 3×"), seen[1])
    assert.match(seen[2], /diulang 3×/)
  })

  test("guard loop per-workdir: command sama di repo lain tidak dihitung loop", async () => {
    const hooks = await loadPlugin()
    const cmd = "npm run typecheck-xyz-unique"
    const run = async (id: string, workdir: string) => {
      await hooks["execute.before"]({ tool: "shell", id, input: { command: cmd, workdir } })
      const ev: any = {
        tool: "shell",
        id,
        input: { command: cmd, workdir },
        status: "completed",
        result: { output: `${id}\n` },
      }
      await hooks["execute.after"](ev)
      return String(ev.result.output)
    }
    assert.ok(!(await run("callW1", "/root/builder")).includes("diulang 3×"))
    assert.ok(!(await run("callW2", "/root/deployer")).includes("diulang 3×"))
    assert.ok(!(await run("callW3", "/root/builder")).includes("diulang 3×"))
    assert.match(await run("callW4", "/root/builder"), /diulang 3×/)
  })

  test("docs/tools.md tidak drift dari skema terdaftar (docs:check)", () => {
    const script = path.join(OTF_ROOT, "scripts/generate-docs.mjs")
    const out = execFileSync(process.execPath, [script, "--check"], { cwd: OTF_ROOT, encoding: "utf8", timeout: 120000 })
    assert.match(out, /mutakhir/)
  })

  test("RPC stats mencerminkan kompresi dan emit updated", async () => {
    const hooks = await loadPlugin()
    const rpc = (hooks as any).__rpc as {
      handlers?: Record<string, (input: any) => Promise<any>>
      emitted: Array<[string, unknown]>
    }
    assert.equal(typeof rpc.handlers?.stats, "function")
    const before = await rpc.handlers!.stats({})
    assert.equal(before.compressed, 0)

    const raw = Array.from({ length: 300 }, (_, i) => String(i + 1)).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "rpc1", input: { command: "seq 1 300" } })
    const event: any = {
      tool: "shell",
      id: "rpc1",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw },
    }
    await hooks["execute.after"](event)

    const after = await rpc.handlers!.stats({})
    assert.equal(after.compressed, 1)
    assert.ok(after.beforeChars >= raw.length)
    assert.ok(after.savedPercent > 0)
    assert.ok(rpc.emitted.some(([name]) => name === "updated"))
  })

  test("statistik RPC pulih dari storage setelah setup ulang (lintas restart)", async () => {
    const storageData = new Map<string, unknown>()
    const first = await loadPlugin({}, storageData)
    const raw = Array.from({ length: 300 }, (_, i) => String(i + 1)).join("\n")
    await first["execute.before"]({ tool: "shell", id: "persist1", input: { command: "seq 1 300" } })
    await first["execute.after"]({
      tool: "shell",
      id: "persist1",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw },
    })
    await new Promise((r) => setTimeout(r, 10))
    const second = await loadPlugin({}, storageData)
    const rpc = (second as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }
    const restored = await rpc.handlers!.stats({})
    assert.equal(restored.compressed, 1)
    assert.ok(restored.beforeChars >= raw.length)
    assert.ok(restored.savedPercent > 0)
  })

  test("statistik per sesi: bucket terpisah, default = sesi terakhir aktif", async () => {
    const storageData = new Map<string, unknown>()
    const hooks = await loadPlugin({}, storageData)
    const rpc = (hooks as any).__rpc as {
      handlers?: Record<string, (input: any) => Promise<any>>
      emitted: Array<[string, unknown]>
    }
    const compressOnce = async (id: string, sessionID: string, tag: string) => {
      const raw = Array.from({ length: 300 }, (_, i) => `${tag}-${i}`).join("\n")
      await hooks["execute.before"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" } })
      await hooks["execute.after"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" }, status: "completed", result: { output: raw } })
    }
    await compressOnce("pa1", "ses-a", "a")
    await compressOnce("pb1", "ses-b", "b")
    await compressOnce("pa2", "ses-a", "a2")

    const a = await rpc.handlers!.stats({ sessionID: "ses-a" })
    const b = await rpc.handlers!.stats({ sessionID: "ses-b" })
    const last = await rpc.handlers!.stats({})
    assert.equal(a.compressed, 2)
    assert.equal(b.compressed, 1)
    // Tanpa sessionID: bucket sesi terakhir yang aktif (ses-a).
    assert.equal(last.compressed, 2)
    // Event updated membawa angka bucket sesi yang baru saja terkompresi.
    assert.deepEqual(rpc.emitted.map(([, d]: any) => d.compressed), [1, 1, 2])
    // Payload dan balasan RPC membawa sessionID bucket-nya, supaya TUI
    // bisa menyaring event sesi lain dari yang sedang dilihat.
    assert.deepEqual(rpc.emitted.map(([, d]: any) => d.sessionID), ["ses-a", "ses-b", "ses-a"])
    assert.equal(a.sessionID, "ses-a")
    assert.equal(b.sessionID, "ses-b")
    assert.equal(last.sessionID, "ses-a")
  })

  test("statistik per-tool: byTool tercatat di RPC dan otf_resume, terisolasi per sesi", async () => {
    const storageData = new Map<string, unknown>()
    const hooks = await loadPlugin({}, storageData)
    const rpc = (hooks as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }
    const tools = (hooks as any).__tools as Map<string, any>
    const compressOnce = async (id: string, sessionID: string, tag: string) => {
      const raw = Array.from({ length: 300 }, (_, i) => `${tag}-${i}`).join("\n")
      await hooks["execute.before"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" } })
      await hooks["execute.after"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" }, status: "completed", result: { output: raw } })
    }
    await compressOnce("t1a", "ses-t1", "ta")
    await compressOnce("t1b", "ses-t1", "tb")
    await compressOnce("t2a", "ses-t2", "tc")

    const s1 = await rpc.handlers!.stats({ sessionID: "ses-t1" })
    assert.equal(s1.byTool.length, 1)
    assert.equal(s1.byTool[0].tool, "shell")
    assert.equal(s1.byTool[0].count, 2)
    assert.ok(s1.byTool[0].beforeChars > s1.byTool[0].afterChars)
    const s2 = await rpc.handlers!.stats({ sessionID: "ses-t2" })
    assert.equal(s2.byTool[0].count, 1)

    const res = await tools.get("otf_resume").execute({ sessionID: "ses-t1" }, {})
    const payload = typeof res.content === "string" ? JSON.parse(res.content) : res.output
    assert.equal(payload.ok, true)
    assert.equal(payload.byTool[0].tool, "shell")
    assert.equal(payload.byTool[0].count, 2)
    const miss = await tools.get("otf_resume").execute({ sessionID: "ses-tidak-ada" }, {})
    const missPayload = typeof miss.content === "string" ? JSON.parse(miss.content) : miss.output
    assert.deepEqual(missPayload.byTool, [])
  })

  test("persist dua setup bersamaan: bucket sesi lain tidak tertimpa snapshot basi", async () => {
    const storageData = new Map<string, unknown>()
    const first = await loadPlugin({}, storageData)
    const second = await loadPlugin({}, storageData)
    const compress = async (hooks: any, id: string, sessionID: string, tag: string) => {
      const raw = Array.from({ length: 300 }, (_, i) => `${tag}-${i}`).join("\n")
      await hooks["execute.before"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" } })
      await hooks["execute.after"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" }, status: "completed", result: { output: raw } })
    }
    await compress(first, "m1", "ses-a", "a")
    await compress(second, "m2", "ses-b", "b")
    // Persist dari setup pertama (snapshot sebelum ses-b ada) tidak
    // boleh menghapus bucket ses-b yang baru saja ditulis setup kedua.
    await compress(first, "m3", "ses-a", "a2")
    await new Promise((r) => setTimeout(r, 10))
    const third = await loadPlugin({}, storageData)
    const rpc = (third as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }
    assert.equal((await rpc.handlers!.stats({ sessionID: "ses-a" })).compressed, 2)
    assert.equal((await rpc.handlers!.stats({ sessionID: "ses-b" })).compressed, 1)
  })

  test("statistik per sesi: bucket lama di-prune saat muat; migrasi format kumulatif lama", async () => {
    const now = Date.now()
    const storageData = new Map<string, unknown>([
      [
        "statsBySession",
        {
          "ses-baru": { compressed: 3, beforeChars: 3000, afterChars: 1000, lastReason: "generic-truncate", updatedAt: now },
          "ses-lama": { compressed: 9, beforeChars: 9000, afterChars: 1000, lastReason: "generic-truncate", updatedAt: now - 31 * 24 * 60 * 60 * 1000 },
        },
      ],
    ])
    const hooks = await loadPlugin({}, storageData)
    const rpc = (hooks as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }
    assert.equal((await rpc.handlers!.stats({ sessionID: "ses-baru" })).compressed, 3)
    assert.equal((await rpc.handlers!.stats({ sessionID: "ses-lama" })).compressed, 0)
    // Default = sesi freshest yang selamat dari prune.
    assert.equal((await rpc.handlers!.stats({})).compressed, 3)

    // Migrasi sekali dari key kumulatif lama ("stats") ke bucket default.
    const legacyStorage = new Map<string, unknown>([
      ["stats", { compressed: 5, beforeChars: 5000, afterChars: 2000, lastReason: "generic-truncate" }],
    ])
    const legacyHooks = await loadPlugin({}, legacyStorage)
    const legacyRpc = (legacyHooks as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }
    const migrated = await legacyRpc.handlers!.stats({})
    assert.equal(migrated.compressed, 5)
    assert.equal(migrated.savedPercent, 60)
    // Key legacy dihapus sesudah migrasi.
    assert.equal(legacyStorage.has("stats"), false)

    // Key legacy yatim (statsBySession sudah ada) juga dibersihkan,
    // bukan dibiarkan tertinggal seperti temuan live 20 Des.
    const orphanStorage = new Map<string, unknown>([
      ["statsBySession", { "ses-x": { compressed: 1, beforeChars: 10, afterChars: 5, lastReason: "x", updatedAt: now } }],
      ["stats", { compressed: 53, beforeChars: 100, afterChars: 90, lastReason: "generic-cleanup" }],
    ])
    await loadPlugin({}, orphanStorage)
    assert.equal(orphanStorage.has("stats"), false)
    assert.equal(orphanStorage.has("statsBySession"), true)
  })

  test("auto-reset harian: bucket >24 jam dinolkan saat muat & dibaca, jendela segar utuh", async () => {
    const now = Date.now()
    const HOUR = 60 * 60 * 1000
    const storageData = new Map<string, unknown>([
      [
        "statsBySession",
        {
          // Tanpa windowStartAt (format lama), terakhir aktif 25 jam lalu:
          // dijangkarkan ke updatedAt, lalu langsung lewat 24 jam -> nol.
          "ses-25j": { compressed: 7, beforeChars: 7000, afterChars: 3000, lastReason: "generic-truncate", updatedAt: now - 25 * HOUR },
          // Format lama, terakhir aktif 1 jam lalu: dijangkarkan, utuh.
          "ses-1j": { compressed: 4, beforeChars: 4000, afterChars: 2000, lastReason: "generic-truncate", updatedAt: now - HOUR },
          // Format baru, jendela dimulai 25 jam lalu: dinolkan saat dibaca.
          "ses-jendela": { compressed: 6, beforeChars: 6000, afterChars: 1000, lastReason: "generic-truncate", updatedAt: now - HOUR, windowStartAt: now - 25 * HOUR },
        },
      ],
    ])
    const hooks = await loadPlugin({}, storageData)
    const rpc = (hooks as any).__rpc as { handlers?: Record<string, (input: any) => Promise<any>> }

    const old = await rpc.handlers!.stats({ sessionID: "ses-25j" })
    assert.equal(old.compressed, 0)
    assert.equal(old.beforeChars, 0)
    assert.equal(old.lastReason, "")

    const fresh = await rpc.handlers!.stats({ sessionID: "ses-1j" })
    assert.equal(fresh.compressed, 4)
    assert.equal(fresh.beforeChars, 4000)

    const windowed = await rpc.handlers!.stats({ sessionID: "ses-jendela" })
    assert.equal(windowed.compressed, 0)
    assert.deepEqual(windowed.sessionID, "ses-jendela")
  })

  test("otf-ref + otf_fetch: pointer di footer, jendela eksplisit saja yang masuk, tak ada kebocoran otomatis", async () => {
    const hooks = await loadPlugin({}, new Map<string, unknown>())
    const tools = (hooks as any).__tools as Map<string, any>
    assert.equal(typeof tools.get("otf_fetch")?.execute, "function")
    assert.equal(typeof tools.get("otf_resume")?.execute, "function")
    for (const name of ["otf_fetch", "otf_resume", "otf_search"]) {
      assert.equal(tools.get(name)?.output?.type, "object", `${name} harus mendeklarasikan output schema agar bisa dipanggil via Code Mode`)
    }

    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i + 1}`).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "ref1", sessionID: "ses-ref", input: { command: "seq 1 300" } })
    const event: any = {
      tool: "shell",
      id: "ref1",
      sessionID: "ses-ref",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw, metadata: {} },
    }
    await hooks["execute.after"](event)
    const out: string = event.result.output
    // Footer memuat pointer satu baris, bukan isi penuh.
    const m = /\[otf-ref:([^\]]+)\]/.exec(out)
    assert.ok(m, "footer harus memuat [otf-ref:<id>]")
    const refId = m[1]
    assert.ok(out.length < raw.length, "output terkompresi tetap jauh lebih kecil dari aslinya")
    // Baris tengah yang dibuang TIDAK ikut di output terkompresi.
    assert.doesNotMatch(out, /\nbaris-150\n/)

    // Resume: listing saja, state block di bawah 2.048 char.
    const resumeRes = await tools.get("otf_resume").execute({ sessionID: "ses-ref" }, {})
    const resume = typeof resumeRes.content === "string" ? JSON.parse(resumeRes.content) : resumeRes.output
    assert.equal(resume.ok, true)
    assert.ok(resume.entries.some((e: any) => e.id === refId))
    assert.ok(resume.stateBlock.length <= 2048)

    // Fetch jendela eksplisit: hanya baris yang diminta.
    const fetchRes = await tools.get("otf_fetch").execute({ id: refId, sessionID: "ses-ref", fromLine: 148, count: 5 }, {})
    const fetched = typeof fetchRes.content === "string" ? JSON.parse(fetchRes.content) : fetchRes.output
    assert.equal(fetched.ok, true, JSON.stringify(fetched))
    assert.equal(fetched.fromLine, 148)
    assert.equal(fetched.toLine, 152)
    assert.equal(fetched.totalLines, 300)
    assert.match(fetched.text, /baris-150/)
    assert.doesNotMatch(fetched.text, /baris-200/)

    // Id tak dikenal -> error jujur, bukan string kosong yang tampak sukses.
    const missRes = await tools.get("otf_fetch").execute({ id: "tidak-ada-123", sessionID: "ses-ref" }, {})
    const miss = typeof missRes.content === "string" ? JSON.parse(missRes.content) : missRes.output
    assert.equal(miss.ok, false)
  })

  test("otf_search: keyword menemukan baris tengah yang tidak masuk konteks, hanya cuplikan pendek yang kembali", async () => {
    const hooks = await loadPlugin({}, new Map<string, unknown>())
    const tools = (hooks as any).__tools as Map<string, any>
    assert.equal(typeof tools.get("otf_search")?.execute, "function")

    const SES = `ses-search-${Date.now().toString(36)}`
    const lines = Array.from({ length: 300 }, (_, i) => `baris-${i + 1}`)
    lines[149] = "target tengah NEEDLE-XYZ unik"
    const raw = lines.join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "srch1", sessionID: SES, input: { command: "seq 1 300" } })
    const event: any = {
      tool: "shell",
      id: "srch1",
      sessionID: SES,
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw, metadata: {} },
    }
    await hooks["execute.after"](event)
    const refId = /\[otf-ref:([^\]]+)\]/.exec(event.result.output)?.[1]
    assert.ok(refId)
    // Baris tengah memang tidak ada di output terkompresi...
    assert.doesNotMatch(event.result.output, /NEEDLE-XYZ/)

    // ...tetapi ketemu lewat pencarian (case-insensitive).
    const res = await tools.get("otf_search").execute({ query: "needle-xyz", sessionID: SES }, {})
    const found = typeof res.content === "string" ? JSON.parse(res.content) : res.output
    assert.equal(found.ok, true, JSON.stringify(found))
    assert.equal(found.matches.length, 1)
    assert.equal(found.matches[0].id, refId)
    assert.equal(found.matches[0].line, 150)
    assert.match(found.matches[0].text, /NEEDLE-XYZ/)
    assert.ok(found.matches[0].text.length <= 300)
    assert.equal(found.truncated, false)

    // Query kosong ditolak jujur; query tak ketemu sukses dengan match kosong.
    const emptyRes = await tools.get("otf_search").execute({ query: "  ", sessionID: SES }, {})
    const empty = typeof emptyRes.content === "string" ? JSON.parse(emptyRes.content) : emptyRes.output
    assert.equal(empty.ok, false)
    const missRes = await tools.get("otf_search").execute({ query: "tidak-ada-xyz", sessionID: SES }, {})
    const miss = typeof missRes.content === "string" ? JSON.parse(missRes.content) : missRes.output
    assert.equal(miss.ok, true)
    assert.deepEqual(miss.matches, [])
  })

  test("otf_search: limit dihormati dan pencarian terisolasi per sesi", async () => {
    const hooks = await loadPlugin({}, new Map<string, unknown>())
    const tools = (hooks as any).__tools as Map<string, any>
    const compress = async (id: string, sessionID: string, tag: string) => {
      const raw = Array.from({ length: 300 }, (_, i) => `${tag}-matcha-${i + 1}`).join("\n")
      await hooks["execute.before"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" } })
      const event: any = { tool: "shell", id, sessionID, input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return /\[otf-ref:([^\]]+)\]/.exec(event.result.output)?.[1]
    }
    const SES_A = `ses-s-a-${Date.now().toString(36)}`
    const SES_B = `ses-s-b-${Date.now().toString(36)}`
    const refA = await compress("srch-a", SES_A, "alpha")
    const refB = await compress("srch-b", SES_B, "beta")
    assert.ok(refA && refB && refA !== refB)

    const res = await tools.get("otf_search").execute({ query: "MATCHA", sessionID: SES_A, limit: 2 }, {})
    const found = typeof res.content === "string" ? JSON.parse(res.content) : res.output
    assert.equal(found.ok, true, JSON.stringify(found))
    assert.equal(found.matches.length, 2)
    assert.deepEqual(found.matches.map((m: any) => m.line), [1, 2])
    assert.ok(found.matches.every((m: any) => m.id === refA), "tidak boleh ada match dari sesi lain")
    assert.equal(found.truncated, true)
  })

  test("jalur historis (context): hasil lama tanpa penanda ditekan, yang terakhir & yang sudah terkompresi tidak disentuh", async () => {
    const hooks = await loadPlugin({}, new Map<string, unknown>())
    assert.equal(typeof hooks["context"], "function")
    const big = Array.from({ length: 300 }, (_, i) => `hist-${i + 1}`).join("\n")
    const already = Array.from({ length: 300 }, (_, i) => `sudah-${i + 1}`).join("\n") + "\n[otf] hemat 90% (x→y char, generic)"
    const last = Array.from({ length: 300 }, (_, i) => `terakhir-${i + 1}`).join("\n")
    const short = "pendek\n"
    const toolMsg = (name: string, value: string) => ({
      role: "tool",
      content: [{ type: "tool-result", id: `id-${name}`, name, result: { type: "text", value } }],
    })
    const event: any = {
      sessionID: "ses-hist",
      messages: [
        toolMsg("shell", big),
        toolMsg("shell", already),
        toolMsg("read", big),
        toolMsg("shell", short),
        toolMsg("shell", last),
      ],
    }
    await hooks["context"](event)
    const texts = event.messages.map((m: any) => m.content[0].result.value as string)
    // Historis besar tanpa penanda: terkompresi + pointer.
    assert.match(texts[0], /\[otf\] hemat/)
    assert.match(texts[0], /\[otf-ref:/)
    assert.doesNotMatch(texts[0], /\nhist-150\n/)
    // Sudah ada penanda: utuh (idempotent).
    assert.equal(texts[1], already)
    // read: blokir keras, tidak pernah disentuh.
    assert.equal(texts[2], big)
    // Pendek: di bawah ambang, utuh.
    assert.equal(texts[3], short)
    // Hasil terakhir: wilayah execute.after, tidak disentuh jalur ini.
    assert.equal(texts[4], last)

    // Panggilan kedua: idempotent, teks historis tidak berubah lagi.
    const afterFirst = texts[0]
    await hooks["context"](event)
    assert.equal(event.messages[0].content[0].result.value, afterFirst)
  })

  test("json-shape: JSON array besar yang tak hemat minify diringkas jadi bentuk, bukan head+tail", async () => {
    const { describeJsonShape } = await import("../src/filters.ts")
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, name: `name-${i}`, price: i * 1.5, active: i % 2 === 0 }))
    const text = JSON.stringify(rows)
    const shape = describeJsonShape(text)
    assert.ok(shape, "array 500 baris harus menghasilkan shape")
    assert.equal(shape!.reason, "json-shape")
    const joined = shape!.lines.join("\n")
    assert.match(joined, /500 baris/)
    assert.match(joined, /kolom: id:number, name:string, price:number, active:boolean/)
    assert.match(joined, /sampel 1:/)
    assert.ok(shape!.lines.join("\n").length < text.length * 0.1, "shape harus jauh lebih kecil dari aslinya")
    // Array pendek / skalar: bukan shape.
    assert.equal(describeJsonShape(JSON.stringify([{ a: 1 }])), null)
    assert.equal(describeJsonShape("42"), null)
  })

  test("bentuk content string juga diproses", async () => {
    const hooks = await loadPlugin()
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "c2", input: { command: "seq 1 300" } })
    const event: any = {
      tool: "shell",
      id: "c2",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { content: raw },
    }
    await hooks["execute.after"](event)
    assert.match(event.result.content, /\[otf\] hemat/)
  })

  test("tool non-shell dan output pendek tidak diubah", async () => {
    const hooks = await loadPlugin()
    const event: any = {
      tool: "read",
      id: "c3",
      input: { path: "x.go" },
      status: "completed",
      result: { output: "isi file" },
    }
    await hooks["execute.after"](event)
    assert.equal(event.result.output, "isi file")

    const small: any = {
      tool: "shell",
      id: "c4",
      input: { command: "echo halo" },
      status: "completed",
      result: { output: "halo\n" },
    }
    await hooks["execute.after"](small)
    assert.equal(small.result.output, "halo\n")
  })

  test("go test lewat hook menghasilkan ringkasan", async () => {
    const hooks = await loadPlugin()
    const raw = [
      "=== RUN   TestA",
      "--- PASS: TestA (0.00s)",
      "PASS",
      "ok  \tgithub.com/x/y\t0.012s",
    ].join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "c5", input: { command: "go test -v ./..." } })
    const event: any = {
      tool: "shell",
      id: "c5",
      input: { command: "go test -v ./..." },
      status: "completed",
      result: { output: raw },
    }
    await hooks["execute.after"](event)
    assert.match(event.result.output, /go test lulus/)
  })

  test("command diambil dari execute.after bila before terlewat", async () => {
    const hooks = await loadPlugin()
    const raw = Array.from({ length: 300 }, (_, i) => `x-${i}`).join("\n")
    const event: any = {
      tool: "bash",
      id: "c6",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw },
    }
    await hooks["execute.after"](event)
    assert.match(event.result.output, /baris dihilangkan/)
  })

  test("statistik RPC tercatat dan event updated ter-emit untuk penanda TUI", async () => {
    const emitted: any[] = []
    const hooks: Record<string, (event: any) => Promise<void> | void> = {}
    let statsHandler: ((input: any) => Promise<any>) | undefined
    const ctx: any = {
      app: { version: "test" },
      options: {},
      tool: {
        hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
          hooks[name] = cb
          return { dispose: async () => {} }
        },
      },
      rpc: {
        register: async (_definition: any, handlers: any) => {
          statsHandler = handlers.stats
          return {
            events: {
              emit: async (...args: any[]) => {
                emitted.push(args)
              },
            },
            dispose: async () => {},
          }
        },
      },
    }
    await (plugin as any).setup(ctx)
    assert.equal(typeof statsHandler, "function")

    assert.deepEqual(await statsHandler!({}), {
      enabled: true,
      mode: "safe",
      compressed: 0,
      beforeChars: 0,
      afterChars: 0,
      savedPercent: 0,
      lastReason: "",
      sessionID: "__default__",
      byTool: [],
    })

    const raw = Array.from({ length: 300 }, (_, i) => String(i + 1)).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "rpc1", input: { command: "seq 1 300" } })
    const event: any = {
      tool: "shell",
      id: "rpc1",
      input: { command: "seq 1 300" },
      status: "completed",
      result: { output: raw },
    }
    await hooks["execute.after"](event)

    const after = await statsHandler!({})
    assert.equal(after.compressed, 1)
    assert.ok(after.beforeChars > after.afterChars)
    assert.ok(after.savedPercent > 50)
    assert.equal(after.lastReason, "generic-truncate")
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0][0], "updated")
    assert.equal(emitted[0][1].compressed, 1)
    assert.ok(emitted[0][1].savedPercent > 50)
  })

  test("enabled=false: hook tidak mendaftar", async () => {
    const hooks = await loadPlugin({ enabled: false })
    assert.deepEqual(Object.keys(hooks), [])
  })
})

describe("optimasi: dedupe sesi + grep opt-in", () => {
  test("output identik kedua kalinya diganti penanda; compaction membersihkan cache", async () => {
    const hooks = await loadPlugin()
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    const runOnce = async (id: string) => {
      await hooks["execute.before"]({ tool: "shell", id, input: { command: "seq 1 300" } })
      const event: any = { tool: "shell", id, input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return event.result
    }
    const first = await runOnce("d1")
    assert.match(first.output, /hemat/)
    const second = await runOnce("d2")
    assert.match(second.output, /output identik dengan panggilan/)
    assert.equal(second.metadata.otf.reason, "session-dedupe")
    assert.ok(second.metadata.otf.beforeTokens > second.metadata.otf.afterTokens)
    // Token metadata adalah estimasi estimator lokal, bukan angka terukur provider.
    assert.equal(second.metadata.otf.tokenSource, "estimated")
    assert.equal(typeof second.metadata.otf.budgetNearLimit, "boolean")

    assert.equal(typeof hooks["compaction"], "function")
    await hooks["compaction"]({})
    const third = await runOnce("d3")
    assert.match(third.output, /hemat/)
    assert.notEqual(third.metadata.otf.reason, "session-dedupe")
  })

  test("peringatan anggaran: hasil kompresi mendekati maxLines ditandai △ + metadata", async () => {
    const hooks = await loadPlugin({ maxLines: 100 })
    const raw = Array.from({ length: 300 }, (_, i) => `baris-anggaran-${i}`).join("\n")
    await hooks["execute.before"]({ tool: "shell", id: "b1", input: { command: "seq 1 300" } })
    const event: any = { tool: "shell", id: "b1", input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
    await hooks["execute.after"](event)
    assert.match(event.result.output, /△ mendekati batas output/)
    assert.equal(event.result.metadata.otf.budgetNearLimit, true)
    assert.equal(event.result.metadata.otf.tokenSource, "estimated")
  })

  test("dedupe tidak berlaku untuk tool execute (hasil query Code Mode tidak disembunyikan di balik penanda)", async () => {
    const hooks = await loadPlugin({ tools: ["shell", "execute"] })
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    const runOnce = async (id: string) => {
      await hooks["execute.before"]({ tool: "execute", id, input: { script: "query()" } })
      const event: any = { tool: "execute", id, input: { script: "query()" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return event.result
    }
    const first = await runOnce("x1")
    const second = await runOnce("x2")
    assert.doesNotMatch(second.output, /output identik dengan panggilan/)
    const normRef = (s: string) => s.replace(/\[otf-ref:[^\]]+\]/g, "[otf-ref:<id>]").replace(/id:"[^"]+"/g, 'id:"<id>"')
    assert.equal(normRef(second.output), normRef(first.output), "output execute kedua identik dengan pertama (dikompresi normal, tanpa penanda dedupe)")
  })

  test("tool grep opt-in dikelompokkan per file", async () => {
    const hooks = await loadPlugin({ tools: ["shell", "grep"] })
    const raw = Array.from({ length: 30 }, (_, i) => `src/a.ts:${i + 1}: cocok ${i}`).join("\n")
    await hooks["execute.before"]({ tool: "grep", id: "g1", input: { pattern: "cocok" } })
    const event: any = { tool: "grep", id: "g1", input: { pattern: "cocok" }, status: "completed", result: { output: raw, metadata: {} } }
    await hooks["execute.after"](event)
    assert.match(event.result.output, /grep: 30 match di 1 file/)
    assert.equal(event.result.metadata.otf.reason, "grep-group")
  })

  test("OTF-1: output sama di sessionID berbeda tidak tertelan dedupe sesi lain", async () => {
    const hooks = await loadPlugin()
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    const runOnce = async (id: string, sessionID: string) => {
      await hooks["execute.before"]({ tool: "shell", id, sessionID, input: { command: "seq 1 300" } })
      const event: any = { tool: "shell", id, sessionID, input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return event.result
    }
    const induk = await runOnce("s1", "ses-induk")
    assert.match(induk.output, /hemat/)
    // Sesi anak dengan output identik: output penuh (terkompresi), bukan penanda induk.
    const anak = await runOnce("s2", "ses-anak")
    assert.doesNotMatch(anak.output, /output identik dengan panggilan/)
    assert.notEqual(anak.metadata.otf.reason, "session-dedupe")
    assert.match(anak.output, /hemat/)
    // Di sesi yang sama barulah dedupe berlaku.
    const keduaDiInduk = await runOnce("s3", "ses-induk")
    assert.match(keduaDiInduk.output, /output identik dengan panggilan/)
    assert.equal(keduaDiInduk.metadata.otf.reason, "session-dedupe")
  })

  test("OTF-1: hit dedupe dievict (one-shot) — re-run sadar berikutnya mendapat output penuh", async () => {
    const hooks = await loadPlugin()
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    const runOnce = async (id: string) => {
      await hooks["execute.before"]({ tool: "shell", id, sessionID: "ses-evict", input: { command: "seq 1 300" } })
      const event: any = { tool: "shell", id, sessionID: "ses-evict", input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return event.result
    }
    assert.match((await runOnce("e1")).output, /hemat/)
    const hit = await runOnce("e2")
    assert.equal(hit.metadata.otf.reason, "session-dedupe")
    // Entry sudah dievict saat hit, jadi panggilan berikutnya TIDAK kena
    // penanda yang sama selamanya — output penuh dikembalikan lagi.
    const rerun = await runOnce("e3")
    assert.notEqual(rerun.metadata.otf.reason, "session-dedupe")
    assert.doesNotMatch(rerun.output, /output identik dengan panggilan/)
    assert.match(rerun.output, /hemat/)
  })

  test("OTF-2: registrasi hook compaction gagal menonaktifkan dedupe (fail-open)", async () => {
    const hooks: Record<string, (event: any) => Promise<void> | void> = {}
    const ctx: any = {
      app: { version: "test" },
      options: {},
      tool: {
        hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
          hooks[name] = cb
          return { dispose: async () => {} }
        },
      },
      session: {
        hook: async () => {
          throw new Error("compaction tidak bisa didaftar")
        },
      },
    }
    await (plugin as any).setup(ctx)
    const raw = Array.from({ length: 300 }, (_, i) => `baris-${i}`).join("\n")
    const runOnce = async (id: string) => {
      await hooks["execute.before"]({ tool: "shell", id, sessionID: "ses-x", input: { command: "seq 1 300" } })
      const event: any = { tool: "shell", id, sessionID: "ses-x", input: { command: "seq 1 300" }, status: "completed", result: { output: raw, metadata: {} } }
      await hooks["execute.after"](event)
      return event.result
    }
    assert.match((await runOnce("f1")).output, /hemat/)
    const kedua = await runOnce("f2")
    // Dedupe mati: panggilan identik kedua tetap dikompresi biasa, bukan penanda.
    assert.notEqual(kedua.metadata.otf.reason, "session-dedupe")
    assert.match(kedua.output, /hemat/)
  })
})

describe("shim V1", () => {
  test("server() menyediakan hook eksekusi", async () => {
    const hooks = await (plugin as any).server()
    assert.equal(typeof hooks["tool.execute.before"], "function")
    assert.equal(typeof hooks["tool.execute.after"], "function")

    const raw = Array.from({ length: 300 }, (_, i) => `y-${i}`).join("\n")
    await hooks["tool.execute.before"]({ callID: "v1" }, { args: { command: "seq 1 300" } })
    const output: any = { title: "shell", output: raw, metadata: {} }
    await hooks["tool.execute.after"]({ callID: "v1" }, output)
    assert.match(output.output, /\[otf\] hemat/)
    assert.ok(output.metadata.otf)
  })

  test("OTF-2: dedupe dimatikan di V1 — output identik kedua tidak jadi penanda", async () => {
    const hooks = await (plugin as any).server()
    const raw = Array.from({ length: 300 }, (_, i) => `z-${i}`).join("\n")
    const runOnce = async (callID: string) => {
      await hooks["tool.execute.before"]({ callID }, { args: { command: "seq 1 300" } })
      const output: any = { title: "shell", output: raw, metadata: {} }
      await hooks["tool.execute.after"]({ callID }, output)
      return output
    }
    assert.match((await runOnce("v1a")).output, /\[otf\] hemat/)
    const kedua = await runOnce("v1b")
    assert.doesNotMatch(kedua.output, /output identik dengan panggilan/)
    assert.notEqual(kedua.metadata.otf.reason, "session-dedupe")
    assert.match(kedua.output, /\[otf\] hemat/)
  })
})

describe("usage via otf_resume (mock ctx)", () => {
  test("hanya tiga tool lama terdaftar (tanpa tool usage terpisah)", async () => {
    const hooks: any = await loadPlugin({ usage: true })
    const tools = hooks.__tools as Map<string, any>
    assert.equal(tools.has("otf_fetch"), true)
    assert.equal(tools.has("otf_resume"), true)
    assert.equal(tools.has("otf_search"), true)
    assert.equal(tools.has("otf_usage"), false)
  })
  test("resume fail-open: db tidak ada -> usageError, resume tetap ok", async () => {
    const prev = process.env.OPENCODE_OTF_USAGE_DB
    process.env.OPENCODE_OTF_USAGE_DB = "/nonexistent-dir/opencode.db"
    try {
      const hooks: any = await loadPlugin()
      const tools = hooks.__tools as Map<string, any>
      const res = await tools.get("otf_resume").execute({})
      const payload = typeof res.output === "string" ? JSON.parse(res.output) : res.output
      assert.equal(payload.ok, true)
      assert.match(String(payload.usageError ?? ""), /tidak ditemukan/)
    } finally {
      if (prev === undefined) delete process.env.OPENCODE_OTF_USAGE_DB
      else process.env.OPENCODE_OTF_USAGE_DB = prev
    }
  })
})
