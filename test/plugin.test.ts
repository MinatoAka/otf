import { describe, test } from "node:test"
import assert from "node:assert/strict"
import plugin from "../src/index.ts"

// Simulasi context plugin V2 secukupnya: setup hanya memakai ctx.tool.hook.
async function loadPlugin(options: Record<string, unknown> = {}) {
  const hooks: Record<string, (event: any) => Promise<void> | void> = {}
  const ctx: any = {
    app: { version: "test" },
    options,
    tool: {
      hook: async (name: string, cb: (event: any) => Promise<void> | void) => {
        hooks[name] = cb
        return { dispose: async () => {} }
      },
    },
  }
  await (plugin as any).setup(ctx)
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
})
