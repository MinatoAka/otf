import { describe, test } from "node:test"
import assert from "node:assert/strict"
import {
  compressShellOutput,
  extractCommand,
  isErrorLine,
  resolveOptions,
  stripAnsi,
} from "../src/filters.ts"

const repeat = (s: string, n: number) => Array.from({ length: n }, () => s)

describe("resolveOptions", () => {
  test("default aman", () => {
    const o = resolveOptions({})
    assert.equal(o.enabled, true)
    assert.equal(o.mode, "safe")
    assert.deepEqual(o.tools, ["shell", "bash"])
  })
  test("mode tidak dikenal jatuh ke safe", () => {
    assert.equal(resolveOptions({ mode: "ngebut" }).mode, "safe")
    assert.equal(resolveOptions({ mode: "aggressive" }).mode, "aggressive")
  })
})

describe("stripAnsi & extractCommand", () => {
  test("ansi dibuang", () => {
    assert.equal(stripAnsi("\u001b[31mmerah\u001b[0m"), "merah")
  })
  test("extractCommand dari berbagai bentuk input", () => {
    assert.equal(extractCommand("ls"), "ls")
    assert.equal(extractCommand({ command: "go test ./..." }), "go test ./...")
    assert.equal(extractCommand({ cmd: "pwd" }), "pwd")
    assert.equal(extractCommand({ workdir: "/x" }), "")
    assert.equal(extractCommand(undefined), "")
  })
})

describe("passthrough", () => {
  test("output kecil tidak diubah", () => {
    const r = compressShellOutput("echo halo", "halo\n", {})
    assert.equal(r.changed, false)
    assert.equal(r.output, "halo\n")
  })
  test("enabled=false mematikan semua", () => {
    const raw = repeat("baris", 200).join("\n")
    const r = compressShellOutput("cat file", raw, { enabled: false })
    assert.equal(r.changed, false)
  })
})

describe("go test", () => {
  test("semua lulus (verbose) jadi satu baris ringkasan", () => {
    const raw = [
      "=== RUN   TestA",
      "--- PASS: TestA (0.00s)",
      "=== RUN   TestB",
      "--- PASS: TestB (0.01s)",
      "PASS",
      "ok  \tgithub.com/x/y\t0.012s",
      "ok  \tgithub.com/x/z\t(cached)",
      "?   \tgithub.com/x/kosong\t[no test files]",
    ].join("\n")
    const r = compressShellOutput("go test -v ./...", raw, {})
    assert.equal(r.changed, true)
    assert.match(r.output, /go test lulus/)
    assert.match(r.output, /2 paket ok/)
    assert.match(r.output, /2 test pass/)
    assert.doesNotMatch(r.output, /--- PASS/)
    assert.ok(r.output.length < raw.length)
  })

  test("kegagalan tetap utuh, hanya baris sukses yang dibuang", () => {
    const raw = [
      "=== RUN   TestGagal",
      "    main_test.go:10: ketemu bug",
      "--- FAIL: TestGagal (0.00s)",
      "=== RUN   TestLolos",
      "--- PASS: TestLolos (0.00s)",
      "FAIL",
      "FAIL\tgithub.com/x/y\t0.010s",
      "ok  \tgithub.com/x/z\t0.020s",
      "FAIL",
    ].join("\n")
    const r = compressShellOutput("go test ./...", raw, {})
    assert.match(r.output, /go test gagal/)
    assert.match(r.output, /main_test\.go:10: ketemu bug/)
    assert.match(r.output, /--- FAIL: TestGagal/)
    assert.doesNotMatch(r.output, /--- PASS/)
  })
})

describe("cargo test", () => {
  test("baris ok per-test dibuang, hasil akhir dipertahankan", () => {
    const raw = [
      "running 3 tests",
      "test a::satu ... ok",
      "test a::dua ... ok",
      "test a::tiga ... FAILED",
      "",
      "failures:",
      "    a::tiga",
      "",
      "test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out",
    ].join("\n")
    const r = compressShellOutput("cargo test", raw, {})
    assert.match(r.output, /cargo test/)
    assert.match(r.output, /test result: FAILED/)
    assert.doesNotMatch(r.output, /a::satu \.\.\. ok/)
    assert.match(r.output, /a::tiga \.\.\. FAILED/)
  })
})

describe("jest/vitest & npm test", () => {
  test("baris PASS/✓ dibuang dan diganti hitungan", () => {
    const raw = [
      ...repeat("PASS src/a.test.ts", 3),
      " ✓ src/b.test.ts (4 tests) 12ms",
      "Test Suites: 4 passed, 4 total",
      "Tests:       40 passed, 40 total",
      "Time:        3.2 s",
    ].join("\n")
    const r = compressShellOutput("npm test", raw, {}, "completed")
    assert.match(r.output, /disembunyikan/)
    assert.match(r.output, /Tests:/)
    assert.doesNotMatch(r.output, /PASS src\/a/)
  })
})

describe("git status", () => {
  test("format panjang diringkas per kategori, hint dibuang", () => {
    const raw = [
      "On branch main",
      "Your branch is up to date with 'origin/main'.",
      "",
      "Changes to be committed:",
      "  (use \"git restore --staged <file>...\" to unstage)",
      "\tmodified:   src/main.go",
      "\tnew file:   src/baru.go",
      "",
      "Changes not staged for commit:",
      "  (use \"git add <file>...\" to update what will be committed)",
      "\tmodified:   README.md",
      "",
      "Untracked files:",
      "  (use \"git add <file>...\" to include in what will be committed)",
      "\tnotes.txt",
      "",
      "no changes added to commit",
    ].join("\n")
    const r = compressShellOutput("git status", raw, {})
    assert.match(r.output, /branch main/)
    assert.match(r.output, /staged \(2\)/)
    assert.match(r.output, /src\/baru\.go/)
    assert.match(r.output, /unstaged \(1\)/)
    assert.match(r.output, /untracked \(1\)/)
    assert.doesNotMatch(r.output, /use "git/)
  })
})

describe("git log", () => {
  test("oneline panjang dipotong di 30 commit", () => {
    const raw = repeat("", 0)
      .concat(Array.from({ length: 80 }, (_, i) => `abc${String(i).padStart(4, "0")} judul commit ke-${i}`))
      .join("\n")
    const r = compressShellOutput("git log --oneline", raw, {})
    assert.match(r.output, /50 commit lebih lama/)
    assert.equal(r.afterLines < r.beforeLines, true)
  })
})

describe("git diff", () => {
  test("konteks tak berubah yang panjang disembunyikan", () => {
    const ctx = Array.from({ length: 20 }, (_, i) => ` konteks-${i}`)
    const raw = ["diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt", "@@ -1,23 +1,23 @@", ...ctx, "-lama", "+baru", ...ctx].join("\n")
    const r = compressShellOutput("git diff", raw, {})
    assert.match(r.output, /konteks tak diubah disembunyikan/)
    assert.match(r.output, /-lama/)
    assert.match(r.output, /\+baru/)
    assert.ok(r.afterChars < r.beforeChars)
  })
})

describe("generik", () => {
  test("output panjang dipotong head+tail dengan penanda", () => {
    const raw = [...Array.from({ length: 200 }, (_, i) => `baris-${i}`), "exit code: 0"].join("\n")
    const r = compressShellOutput("seq 1 200", raw, {})
    assert.match(r.output, /baris dihilangkan/)
    assert.match(r.output, /baris-0/)
    assert.match(r.output, /baris-199/)
    assert.ok(r.afterLines < r.beforeLines)
  })

  test("mode safe: kegagalan tidak dipotong di ambang normal", () => {
    const body = Array.from({ length: 200 }, (_, i) => (i === 100 ? "Error: sesuatu rusak" : `baris-${i}`))
    const raw = [...body, "exit code: 1"].join("\n")
    const r = compressShellOutput("./prog", raw, { mode: "safe" })
    // 200 baris < ambang kegagalan safe (500): harus utuh
    assert.match(r.output, /baris-100|Error: sesuatu rusak/)
    assert.equal(r.reason === "generic-truncate", false)
  })

  test("baris duplikat berurutan diringkus jadi ×N", () => {
    const raw = [...repeat("sama", 40), ...repeat("unik", 40), "exit code: 0"].join("\n")
    const r = compressShellOutput("./loop", raw, {})
    assert.match(r.output, /sama ×40/)
  })

  test("baris sangat panjang dipotong", () => {
    const raw = "x".repeat(9000) + "\nexit code: 0"
    const r = compressShellOutput("cat minified.js", raw, {})
    assert.ok(r.afterChars < r.beforeChars)
    assert.match(r.output, /baris dipotong/)
  })
})

describe("build", () => {
  test("baris Compiling massal dibuang saat sukses", () => {
    const raw = [...Array.from({ length: 60 }, (_, i) => `Compiling crate-${i}`), "Finished dev profile in 2.1s"].join("\n")
    const r = compressShellOutput("cargo build", raw, {})
    assert.match(r.output, /progress disembunyikan|Compiling/)
    assert.doesNotMatch(r.output, /Compiling crate-30/)
    assert.match(r.output, /Finished/)
  })
})

describe("footer statistik", () => {
  test("footer hanya muncul bila hematnya nyata", () => {
    const raw = [...Array.from({ length: 300 }, (_, i) => `baris-${i}`), "exit code: 0"].join("\n")
    const r = compressShellOutput("seq 1 300", raw, {})
    assert.match(r.output, /\[otf\] hemat \d+%/ )
    assert.ok(r.savedPercent > 0)
  })
  test("stats=false mematikan footer", () => {
    const raw = [...Array.from({ length: 300 }, (_, i) => `baris-${i}`), "exit code: 0"].join("\n")
    const r = compressShellOutput("seq 1 300", raw, { stats: false })
    assert.doesNotMatch(r.output, /hemat \d+%/)
  })
})

describe("isErrorLine", () => {
  test("mendeteksi error umum", () => {
    assert.equal(isErrorLine("--- FAIL: TestX"), true)
    assert.equal(isErrorLine("panic: runtime error"), true)
    assert.equal(isErrorLine("ok pkg 0.1s"), false)
    assert.equal(isErrorLine("baris biasa"), false)
  })
})
