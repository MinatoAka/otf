import { describe, test } from "node:test"
import assert from "node:assert/strict"
import {
  compressGlobOutput,
  compressGrepOutput,
  compressShellOutput,
  disciplineNudge,
  RepeatCommandGuard,
  estimateTokens,
  extractCommand,
  isErrorLine,
  isSoftTool,
  matchTool,
  outputFingerprint,
  resolveOptions,
  softOptions,
  stripAnsi,
} from "../src/filters.ts"
import { cacheHitRatio, formatUsageReport } from "../src/usage.ts"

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

describe("otf_usage: cacheHitRatio + formatUsageReport", () => {
  test("rasio cache-hit dari angka tercatat; penyebut nol -> null", () => {
    assert.equal(cacheHitRatio({ input: 250, cacheRead: 750 }), 0.75)
    assert.equal(cacheHitRatio({ input: 0, cacheRead: 0 }), null)
  })
  test("laporan melabeli sumber agregat vs per-model dan persen cache-hit", () => {
    const report = formatUsageReport("ses_x", {
      aggregate: { input: 504026018, output: 1858329, reasoning: 1388574, cacheRead: 1591071924, cacheWrite: 0, cost: 0.12736702 },
      perModel: [
        { provider: "opencode", model: "muse-ember-1.1-free", calls: 5117, input: 495609205, output: 1794681, reasoning: 1318337, cacheRead: 1577688160, cacheWrite: 0, cost: 0 },
      ],
      assistantMessages: 5341,
      assistantWithTokens: 5296,
    })
    assert.match(report, /\[agregat server session_v2\]/)
    assert.match(report, /cache-hit.*75,9%/)
    assert.match(report, /opencode\/muse-ember-1\.1-free — 5\.117 panggilan/)
    assert.match(report, /bukan estimasi/)
  })
  test("tanpa agregat dan tanpa pesan bertokens dilaporkan apa adanya", () => {
    const report = formatUsageReport("ses_y", { aggregate: null, perModel: [], assistantMessages: 3, assistantWithTokens: 0 })
    assert.match(report, /tidak ditemukan di session_v2/)
    assert.match(report, /tidak ada pesan assistant bertokens/)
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

describe("disciplineNudge: baca-file via shell & suite-penuh lokal", () => {
  test("baca file via cat/head/tail/sed-print ditandai", () => {
    assert.match(disciplineNudge("cat src/index.ts") ?? "", /baca file pakai tool read/)
    assert.match(disciplineNudge("head -20 log.txt") ?? "", /baca file pakai tool read/)
    assert.match(disciplineNudge("tail -n 5 app.log") ?? "", /baca file pakai tool read/)
    assert.match(disciplineNudge("sed -n '1,40p' src/main.go") ?? "", /baca file pakai tool read/)
  })

  test("bentuk sah tidak ditandai: tail -f, heredoc, redirect tulis, sed -i, filter pipeline", () => {
    assert.equal(disciplineNudge("tail -f app.log"), null)
    assert.equal(disciplineNudge("cat > out.txt <<'EOF'"), null)
    assert.equal(disciplineNudge("cat file.txt > copy.txt"), null)
    assert.equal(disciplineNudge("sed -i 's/a/b/' file.txt"), null)
    assert.equal(disciplineNudge("grep TODO file.txt | head -20"), null)
    assert.equal(disciplineNudge("cat | wc -l"), null)
  })

  test("suite penuh lokal ditandai, bentuk terarah tidak", () => {
    assert.match(disciplineNudge("go test ./...") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("go vet ./... && go test ./... -count=1") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("npm test") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("pytest -q") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("cargo test") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("v test") ?? "", /suite penuh lokal/)
    assert.equal(disciplineNudge("v test vtui/"), null)
    assert.equal(disciplineNudge("go test ./internal/foo/ -run TestBar"), null)
    assert.equal(disciplineNudge("go test -run TestParse ./..."), null)
    assert.equal(disciplineNudge("pytest tests/test_api.py -q"), null)
    assert.equal(disciplineNudge("cargo test parse_config"), null)
    assert.equal(disciplineNudge("npm run build"), null)
    assert.equal(disciplineNudge("ls -la"), null)
    assert.equal(disciplineNudge(""), null)
    // Prosa dalam kutip yang mengandung "|" tidak boleh jadi segmen suite.
    assert.equal(disciplineNudge('git commit -m "catatan | npm test dulu ya"'), null)
    assert.match(disciplineNudge("echo done; go test ./...") ?? "", /suite penuh lokal/)
    // Detached ke file .log (pola sah untuk angka hasil-test): tidak dinudge.
    assert.equal(disciplineNudge("npm test > /tmp/opencode/builder-test.log 2>&1"), null)
    assert.equal(disciplineNudge("go test ./... >> suite.log"), null)
    // Redirect stderr saja / ke non-.log bukan detached: tetap dinudge.
    assert.match(disciplineNudge("npm test 2>&1") ?? "", /suite penuh lokal/)
    assert.match(disciplineNudge("npm test > out.txt") ?? "", /suite penuh lokal/)
    // Badan heredoc & string kutip berisi pola suite secara harfiah: bukan invocation.
    assert.equal(disciplineNudge("cat >> docs.md <<'EOF'\njalankan go test ./... sekarang\nEOF"), null)
    assert.equal(disciplineNudge("echo 'npm test itu berat'"), null)
  })

  test("pola perluasan: rantai/cd, gh mentah, tmux mentah, grep -r; pipe output bukan rantai", () => {
    assert.match(disciplineNudge("git status --short && git log -1") ?? "", /satu perintah per panggilan/)
    assert.match(disciplineNudge("cd /root/otf && npm run typecheck") ?? "", /satu perintah per panggilan|workdir/)
    assert.match(disciplineNudge("gh run watch 123 --exit-status") ?? "", /deployer_ci_status/)
    assert.match(disciplineNudge("gh run watch 123 --exit-status") ?? "", /directory/)
    assert.match(disciplineNudge("gh release view v1.0.0") ?? "", /deployer_github_release/)
    assert.match(disciplineNudge("tmux capture-pane -t sm -p") ?? "", /builder_tui_capture/)
    assert.match(disciplineNudge("grep -rn TODO src --include='*.ts'") ?? "", /tool grep\/glob/)
    assert.equal(disciplineNudge("git log --oneline | head -5"), null)
    assert.equal(disciplineNudge("git status --short"), null)
  })

  test("RepeatCommandGuard: nudge hanya tepat pada pengulangan ke-3, lalu diam", () => {
    const g = new RepeatCommandGuard()
    assert.equal(g.note("s|cmd-a"), null)
    assert.equal(g.note("s|cmd-a"), null)
    assert.match(g.note("s|cmd-a") ?? "", /diulang 3×/)
    assert.equal(g.note("s|cmd-a"), null)
    assert.equal(g.note("s|cmd-b"), null)
    assert.equal(g.note("lain|cmd-a"), null)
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

describe("v test", () => {
  const opts = { minLines: 5, minBytes: 100 }
  test("modul ok diringkas, FAIL & error dipertahankan", () => {
    const raw = [
      "---- Testing... ----",
      "ok    vtui 0.012s",
      "ok    vtui/render 0.003s",
      "FAIL  vtui/app 0.010s",
      "app.v:12:3: error: sesuatu rusak di sini",
      "---- Summary ----",
      "1 failed, 2 passed",
    ].join("\n")
    const r = compressShellOutput("v test", raw, opts, "completed")
    assert.equal(r.reason, "v-test")
    assert.match(r.output, /✗ v test — 2 modul ok/)
    assert.match(r.output, /2 modul ok/)
    assert.match(r.output, /app\.v:12:3: error/)
    assert.ok(r.output.length < raw.length)
  })

  test("semua lulus: header centang tanpa badan", () => {
    const raw = ["---- Testing... ----", "ok    vtui 0.012s", "ok    vtui/render 0.003s"].join("\n")
    const r = compressShellOutput("v test vtui/", raw, opts, "completed")
    assert.equal(r.reason, "v-test")
    assert.match(r.output, /✓ v test — 2 modul ok/)
  })

  test("echo berisi frasa v test tidak terklasifikasi v-test", () => {
    const raw = Array.from({ length: 20 }, (_, i) => `baris ${i}`).join("\n")
    const r = compressShellOutput('echo "v test akan jalan nanti"', raw, opts, "completed")
    assert.notEqual(r.reason, "v-test")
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

describe("GitHub Actions CI", () => {
  test("progress baris dibuang, annotation dan hasil dipertahankan", () => {
    const raw = [
      "Downloading packages...",
      "Installing dependencies...",
      "Fetching cache...",
      "::error file=app.js,line=1::Something went wrong",
      "::warning file=app.js,line=2::Deprecated API",
      "Tests: 40 passed",
      "All done"
    ].join("\n")
    const r = compressShellOutput("npm ci && npm test github-actions", raw, {})
    assert.match(r.output, /progress CI disembunyikan/)
    assert.match(r.output, /::error/)
    assert.match(r.output, /Something went wrong/)
    assert.match(r.output, /Deprecated API/)
    assert.match(r.output, /Tests: 40 passed/)
    assert.doesNotMatch(r.output, /Downloading packages/)
  })

  test("output kecil tanpa progress tetap passthrough", () => {
    const raw = ["::error file=app.js::Fail", "done"].join("\n")
    const r = compressShellOutput("npm test github-actions", raw, {})
    assert.equal(r.changed, false)
    assert.match(r.output, /::error file=app.js::Fail/)
  })
})

describe("Rust/Cargo expanded", () => {
  test("cargo bench dan rustc diagnostic punya jalur khusus", () => {
    const bench = compressShellOutput("cargo bench", "running 50 tests\ntest bench_one ... ok\ntest bench_two ... ok\ntest result: ok. 50 passed", {})
    assert.match(bench.output, /cargo bench|cargo rust/i)

    const rustc = compressShellOutput("rustc main.rs", [
      "warning: unused variable: `x`",
      "  --> main.rs:3:9",
      "   |",
      "   = help: prefix ...",
      "",
      "error[E0382]: borrow of moved value",
      " --> src/main.rs:4:5",
    ].join("\n"), {})
    assert.match(rustc.output, /unused variable|borrow of moved value|main\.rs:3:9|src\/main\.rs:4:5/)
  })

  test("rustfmt output progress tidak menutupi error", () => {
    const r = compressShellOutput("rustfmt src/main.rs", "Diff in src/main.rs at line 4:\n-old\n+new\nerror: could not format src/main.rs", {})
    assert.match(r.output, /Diff in|could not format|src\/main\.rs/)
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

describe("optimasi: segment, format baru, json, dedupe warning", () => {
  test("command gabungan: segmen pertama yang spesifik menang", () => {
    const out = compressShellOutput(
      "npm run build && go test ./...",
      ["Compiling app", ...repeat("Compiling dep", 30), "ok pkg 0.1s", ""].join("\n"),
      {},
    )
    assert.match(out.output, /progress|go test|baris/i)
    assert.ok(out.changed)
  })

  test("go vet dikelompokkan dan didedupe", () => {
    const lines = [
      "# example.com/x",
      ...repeat("main.go:10:2: declared and not used: x", 5),
      "util.go:3:6: unreachable code",
    ]
    const out = compressShellOutput("go vet ./...", lines.join("\n"), {})
    assert.match(out.output, /go vet: 6 diagnostik di 2 file/)
    assert.match(out.output, /×5/)
  })

  test("traceback Python panjang diringkas ke frame terakhir + exception", () => {
    const lines = ["Traceback (most recent call last):"]
    for (let i = 0; i < 10; i++) lines.push(`  File "/app/mod${i}.py", line ${i + 1}, in f${i}`, `    do_${i}()`)
    lines.push("ValueError: data rusak")
    const out = compressShellOutput("python3 main.py", lines.join("\n"), {})
    assert.match(out.output, /traceback Python diringkas: 10 frame/)
    assert.match(out.output, /ValueError: data rusak/)
    assert.ok(out.output.length < lines.join("\n").length)
  })

  test("listing find dikelompokkan per direktori", () => {
    const lines = [
      ...Array.from({ length: 30 }, (_, i) => `src/file${i}.ts`),
      ...Array.from({ length: 25 }, (_, i) => `src/components/c${i}.tsx`),
    ]
    const out = compressShellOutput("find . -type f", lines.join("\n"), {})
    assert.match(out.output, /listing: 55 entri di 2 direktori/)
    assert.match(out.output, /src\/: 30/)
  })

  test("JSON pretty di-minify lossless", () => {
    const obj = { nama: "bot", nilai: [1, 2, 3], aktif: true }
    const pretty = JSON.stringify(obj, null, 2)
    const longPretty = repeat(pretty, 30).join("\n")
    // satu dokumen JSON valid saja yang didukung: pakai satu objek besar
    const big = { daftar: Array.from({ length: 60 }, (_, i) => ({ id: i, nama: `item-${i}` })) }
    const text = JSON.stringify(big, null, 2)
    const out = compressShellOutput("cat data.json", text, {})
    assert.match(out.output, /json-minify/)
    assert.deepEqual(JSON.parse(out.output.split("\n").find((l) => l.startsWith("{"))!), big)
    void longPretty
  })

  test("warning duplikat non-berurutan diringkas ×N di generik", () => {
    const lines = [
      "WARNING: deprecated cara lama dipakai",
      "baris proses 1",
      "WARNING: deprecated cara lama dipakai",
      "baris proses 2",
      "WARNING: deprecated cara lama dipakai",
      ...Array.from({ length: 150 }, (_, i) => `hasil ${i}`),
    ]
    const out = compressShellOutput("python3 app.py", lines.join("\n"), {})
    assert.match(out.output, /WARNING: deprecated cara lama dipakai ×3/)
  })

  test("estimasi token + fingerprint stabil", () => {
    assert.ok(estimateTokens("halo dunia ".repeat(100)) > 10)
    assert.equal(outputFingerprint("abc"), outputFingerprint("abc"))
    assert.notEqual(outputFingerprint("abc"), outputFingerprint("abd"))
    const out = compressShellOutput("seq 1 300", Array.from({ length: 300 }, (_, i) => String(i + 1)).join("\n"), {})
    assert.ok(out.beforeTokens > out.afterTokens)
  })
})

describe("grep/glob output", () => {
  test("grep dikelompokkan per file dengan cap per file", () => {
    const lines = [
      ...Array.from({ length: 25 }, (_, i) => `src/a.ts:${i + 1}: match ${i}`),
      "src/b.ts:3: error: gagal total",
    ]
    const out = compressGrepOutput(lines.join("\n"), {})
    assert.match(out.output, /grep: 26 match di 2 file/)
    assert.match(out.output, /src\/a\.ts \(25\):/)
    assert.match(out.output, /match lain di file ini/)
    assert.ok(out.changed)
  })

  test("glob panjang dikelompokkan per direktori", () => {
    const lines = [
      ...Array.from({ length: 40 }, (_, i) => `src/sub/file${i}.ts`),
      ...Array.from({ length: 40 }, (_, i) => `src/other/file${i}.ts`),
    ]
    const out = compressGlobOutput(lines.join("\n"), { maxLines: 60 })
    assert.match(out.output, /glob: 80 path di 2 direktori/)
    assert.match(out.output, /src\/sub\/: 40/)
    assert.ok(out.changed)
  })

  test("grep kecil tidak diubah", () => {
    const out = compressGrepOutput("src/a.ts:1: halo\n", {})
    assert.equal(out.changed, false)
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

describe("regresi audit OTF", () => {
  test("OTF-3: grep yang pengelompokannya mengembang dibiarkan passthrough", () => {
    // Banyak file dengan masing-masing 1 match pendek: heading per file
    // justru membuat hasil lebih panjang dari aslinya.
    const raw = Array.from({ length: 30 }, (_, i) => `f${i}.ts:1:x`).join("\n")
    const out = compressGrepOutput(raw, {})
    assert.equal(out.changed, false)
    assert.equal(out.output, raw)
    assert.equal(out.reason, "passthrough")
  })

  test("OTF-4: traceback mempertahankan log sebelum Traceback dan chain exception", () => {
    const frame = (file: string, i: number) => [`  File "/app/${file}.py", line ${i + 1}, in f${i}`, `    do_${i}()`]
    const lines = [
      "INFO mulai proses",
      "INFO membaca konfigurasi",
      "Traceback (most recent call last):",
      ...Array.from({ length: 8 }, (_, i) => frame(`mod${i}`, i)).flat(),
      "ValueError: error pertama",
      "",
      "During handling of the above exception, another exception occurred:",
      "",
      "Traceback (most recent call last):",
      ...Array.from({ length: 8 }, (_, i) => frame(`lain${i}`, i)).flat(),
      "KeyError: 'kunci hilang'",
    ]
    const raw = lines.join("\n")
    const out = compressShellOutput("python3 app.py", raw, {})
    assert.equal(out.changed, true)
    assert.match(out.output, /INFO mulai proses/)
    assert.match(out.output, /INFO membaca konfigurasi/)
    assert.match(out.output, /ValueError: error pertama/)
    assert.match(out.output, /During handling of the above exception/)
    assert.match(out.output, /KeyError: 'kunci hilang'/)
    assert.ok(out.output.length < raw.length)
  })

  test("OTF-5: go vet pada command gabungan mempertahankan MARKER segmen lain", () => {
    const lines = ["# example.com/x", ...repeat("main.go:10:2: declared and not used: x", 15), "MARKER"]
    const out = compressShellOutput("go vet ./...; echo MARKER", lines.join("\n"), {})
    assert.match(out.output, /go vet: 15 diagnostik di 1 file/)
    assert.match(out.output, /MARKER/)
    assert.equal(out.changed, true)
    // Varian newline dan pipe juga harus terdeteksi segmen vet-nya.
    const out2 = compressShellOutput("go vet ./...\necho MARKER2", lines.join("\n"), {})
    assert.match(out2.output, /go vet:/)
    assert.match(out2.output, /MARKER/)
    const out3 = compressShellOutput("go vet ./... | tee vet.txt", lines.join("\n"), {})
    assert.match(out3.output, /go vet:/)
  })

  test("OTF-7: JSON dari command python di-minify tanpa parse, bigint & duplicate key utuh", () => {
    const lines = [
      "{",
      "  \"id\": 9007199254740993,",
      "  \"raksasa\": 123456789012345678901234567890,",
      "  \"duplikat\": \"pertama\",",
      "  \"duplikat\": \"kedua\",",
      "  \"daftar\": [",
      ...Array.from({ length: 60 }, (_, i) => `    {"id": ${i}, "nama": "item-${i}"}${i < 59 ? "," : ""}`),
      "  ]",
      "}",
    ]
    const out = compressShellOutput("python3 cetak.py", lines.join("\n"), {})
    assert.equal(out.reason, "json-minify")
    // Lexeme angka dipertahankan verbatim — parse->stringify akan
    // membulatkan 9007199254740993 menjadi 9007199254740992.
    assert.ok(out.output.includes("9007199254740993"))
    assert.ok(out.output.includes("123456789012345678901234567890"))
    assert.ok(out.output.includes('"duplikat":"pertama"'))
    assert.ok(out.output.includes('"duplikat":"kedua"'))
  })

  test("OTF-8: git -C /repo status terklasifikasi git-status", () => {
    const raw = [
      "On branch main",
      "",
      "Changes to be committed:",
      "\tmodified:   src/main.go",
      "",
      "Changes not staged for commit:",
      "\tmodified:   README.md",
    ].join("\n")
    const out = compressShellOutput("git -C /repo status", raw, {})
    assert.equal(out.reason, "git-status")
    assert.match(out.output, /branch main/)
    assert.match(out.output, /staged \(1\)/)
    assert.match(out.output, /unstaged \(1\)/)
  })

  test("OTF-8: kata di dalam quote tidak memberi klasifikasi palsu", () => {
    const raw = ["--- PASS: TestA (0.00s)", "ok  \tgithub.com/x/y\t0.012s"].join("\n")
    const out = compressShellOutput('echo "go test passed"', raw, {})
    assert.equal(out.reason, "passthrough")
    assert.match(out.output, /--- PASS: TestA/)
  })

  test("OTF-6: listing mempertahankan baris Permission denied dari find", () => {
    const lines = [
      ...Array.from({ length: 30 }, (_, i) => `src/file${i}.ts`),
      ...Array.from({ length: 25 }, (_, i) => `src/components/c${i}.tsx`),
      "find: 'src/secret': Permission denied",
    ]
    const out = compressShellOutput("find . -type f", lines.join("\n"), {})
    assert.match(out.output, /listing: 56 entri/)
    assert.match(out.output, /Permission denied/)
  })

  test("OTF-6: ls -R polos ter-parse per seksi direktori", () => {
    const lines = [
      "src:",
      ...Array.from({ length: 30 }, (_, i) => `file${i}.ts`),
      "",
      "src/sub:",
      ...Array.from({ length: 25 }, (_, i) => `c${i}.tsx`),
    ]
    const out = compressShellOutput("ls -R src", lines.join("\n"), {})
    assert.match(out.output, /listing: 55 entri di 2 direktori/)
    assert.match(out.output, /src\/: 30/)
    assert.match(out.output, /src\/sub\/: 25/)
  })

  test("git diff --stat: daftar file panjang diringkas, ringkasan dipertahankan", () => {
    const files = Array.from({ length: 60 }, (_, i) => ` src/mod/file${i}.ts | ${i + 1} ++++----`)
    const raw = [...files, " 60 files changed, 300 insertions(+), 120 deletions(-)"].join("\n")
    const r = compressShellOutput("git diff --stat HEAD", raw, {})
    assert.equal(r.reason, "git-stat")
    assert.match(r.output, /git stat: 60 file/)
    assert.match(r.output, /\+45 file lain disembunyikan/)
    assert.match(r.output, /60 files changed/)
    assert.doesNotMatch(r.output, /file59\.ts/)
    assert.ok(r.afterChars < r.beforeChars)
  })

  test("git show --stat: terklasifikasi git-stat", () => {
    const files = Array.from({ length: 40 }, (_, i) => ` src/x/f${i}.go | 2 +-`)
    const raw = ["commit abcdef1234567890", ...files, " 40 files changed, 10 insertions(+), 5 deletions(-)"].join("\n")
    const r = compressShellOutput("git show --stat HEAD", raw, {})
    assert.equal(r.reason, "git-stat")
    assert.match(r.output, /40 files changed/)
  })

  test("baris log identik tersebar (≥5×) diringkas jadi ×N, baris kurung utuh", () => {
    const dup = "2026-01-01 INFO worker heartbeat ok"
    const lines: string[] = []
    for (let i = 0; i < 8; i++) {
      lines.push(`baris unik nomor ${i} dengan konten berbeda`, dup, "}")
    }
    lines.push("exit code: 0")
    const r = compressShellOutput("./server", lines.join("\n"), {})
    assert.match(r.output, /worker heartbeat ok ×8/)
    // Baris "}" tidak pernah ikut diringkas sebagai duplikat log-like.
    assert.equal(r.output.split("\n").filter((l) => l.trim() === "}").length, 8)
  })

  test("matchTool: wildcard prefix cocok, persis cocok, blocklist selalu menolak", () => {
    assert.equal(matchTool("builder_tui_capture", ["builder_*"]), true)
    assert.equal(matchTool("shell", ["shell"]), true)
    assert.equal(matchTool("shell", ["bash"]), false)
    assert.equal(matchTool("read", ["read", "*"]), false)
    assert.equal(matchTool("edit", ["*"]), false)
    assert.equal(matchTool("write", ["write"]), false)
    assert.equal(matchTool("skill", ["skill_*"]), false)
    assert.equal(matchTool("question", ["question"]), false)
  })

  test("jalur soft: JSON plugin di-minify lossless tanpa memotong isi", () => {
    const data = { hasil: Array.from({ length: 300 }, (_, i) => ({ id: i, nama: `item-${i}` })) }
    const raw = JSON.stringify(data, null, 2)
    const r = compressShellOutput("builder_tui_capture", raw, softOptions({}), "completed")
    assert.equal(r.reason, "json-minify")
    const parsed = JSON.parse(r.output.replace(/\n\[otf\] hemat.*$/, ""))
    assert.equal(parsed.hasil.length, 300)
    assert.equal(parsed.hasil[299].nama, "item-299")
  })

  test("jalur soft: teks plugin panjang tidak dipotong head+tail", () => {
    const raw = Array.from({ length: 400 }, (_, i) => `baris hasil plugin nomor ${i}`).join("\n")
    const r = compressShellOutput("memory_catalog", raw, softOptions({}), "completed")
    assert.match(r.output, /nomor 200/)
    assert.doesNotMatch(r.output, /baris dihilangkan/)
  })

  test("isSoftTool mencakup websearch dan writer_*", () => {
    assert.equal(isSoftTool("websearch"), true)
    assert.equal(isSoftTool("webfetch"), true)
    assert.equal(isSoftTool("writer_brief"), true)
    assert.equal(isSoftTool("writer_fact_check"), true)
    assert.equal(isSoftTool("shell"), false)
    assert.equal(isSoftTool("read"), false)
  })

  test("OTF-9: fingerprint berpadding+berpemisah, token dihitung per code point", () => {
    assert.match(outputFingerprint("abc"), /^\d+:[0-9a-f]{8}:[0-9a-f]{8}$/)
    // Emoji & CJK Ext-B adalah satu code point (length UTF-16 = 2):
    // 1 token per code point, bukan setengahnya.
    assert.equal(estimateTokens("😀".repeat(100)), 100)
    assert.equal(estimateTokens("\u{20000}".repeat(100)), 100)
    assert.ok(estimateTokens("a".repeat(100)) < 50)
    assert.equal(estimateTokens("a".repeat(300)), 100) // divisor terkalibrasi: 3 char/token non-CJK
  })
})
