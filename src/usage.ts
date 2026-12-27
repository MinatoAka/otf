// Field `usage` pada hasil otf_resume: laporan token/cost TERCATAT per sesi
// dari opencode.db yang dibuka read-only. Pola akses mengikuti plugin memory
// (subprocess python3 dengan script tertanam, agregasi SQL server-side) —
// jalur yang terbukti hidup di runtime ini, bukan tebakan API client.
// Semua angka di sini tercatat (agregat server / pesan assistant), bukan
// estimasi divisor; formatter melabeli sumber tiap blok angka.
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export interface UsageAggregate {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

export interface UsageModelRow extends UsageAggregate {
  provider: string
  model: string
  calls: number
}

export interface UsageData {
  aggregate: UsageAggregate | null
  perModel: UsageModelRow[]
  assistantMessages: number
  assistantWithTokens: number
}

const USAGE_PY = `
import sqlite3, json, sys
sid = sys.argv[1]
db = sys.argv[2]
try:
    con = sqlite3.connect("file:" + db + "?mode=ro", uri=True)
    cur = con.cursor()
    tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "session_v2" not in tables or "session_message" not in tables:
        print(json.dumps({"ok": False, "error": "tabel sesi v2 (session_v2/session_message) tidak ditemukan di db ini"}))
        raise SystemExit
    row = cur.execute("SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost FROM session_v2 WHERE id = ?", (sid,)).fetchone()
    agg = None
    if row is not None:
        agg = {"input": row[0] or 0, "output": row[1] or 0, "reasoning": row[2] or 0, "cacheRead": row[3] or 0, "cacheWrite": row[4] or 0, "cost": row[5] or 0.0}
    cnt = cur.execute("SELECT COUNT(*), COALESCE(SUM(CASE WHEN json_extract(data, '$.tokens.input') IS NOT NULL THEN 1 ELSE 0 END), 0) FROM session_message WHERE session_id = ? AND type = 'assistant'", (sid,)).fetchone()
    rows = cur.execute("SELECT COALESCE(json_extract(data, '$.model.providerID'), 'unknown'), COALESCE(json_extract(data, '$.model.id'), 'unknown'), COUNT(*), COALESCE(SUM(json_extract(data, '$.tokens.input')), 0), COALESCE(SUM(json_extract(data, '$.tokens.output')), 0), COALESCE(SUM(json_extract(data, '$.tokens.reasoning')), 0), COALESCE(SUM(json_extract(data, '$.tokens.cache.read')), 0), COALESCE(SUM(json_extract(data, '$.tokens.cache.write')), 0), COALESCE(SUM(json_extract(data, '$.cost')), 0) FROM session_message WHERE session_id = ? AND type = 'assistant' AND json_extract(data, '$.tokens.input') IS NOT NULL GROUP BY 1, 2 ORDER BY 4 DESC", (sid,)).fetchall()
    per = [{"provider": r[0], "model": r[1], "calls": r[2], "input": r[3], "output": r[4], "reasoning": r[5], "cacheRead": r[6], "cacheWrite": r[7], "cost": r[8]} for r in rows]
    print(json.dumps({"ok": True, "aggregate": agg, "perModel": per, "assistantMessages": cnt[0], "assistantWithTokens": cnt[1]}))
except SystemExit:
    pass
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
`

/** Path db default mengikuti plugin memory: $XDG_DATA_HOME/opencode/opencode.db atau ~/.local/share/opencode/opencode.db. */
export function defaultOtfDbPath(): string {
  const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "opencode.db")
}

export function resolveOtfDbPath(raw: unknown, cwd: string): string {
  const s = typeof raw === "string" ? raw.trim() : ""
  if (s) return path.isAbsolute(s) ? s : path.resolve(cwd, s)
  // Override eksplisit lewat env (dipakai test agar tidak menyentuh db asli).
  const env = process.env.OPENCODE_OTF_USAGE_DB?.trim()
  if (env) return path.isAbsolute(env) ? env : path.resolve(cwd, env)
  return defaultOtfDbPath()
}

export function runUsageReport(
  dbPath: string,
  sessionID: string,
  timeoutMs = 60000,
): Promise<{ ok: boolean; data?: UsageData; error?: string }> {
  return new Promise((resolve) => {
    if (!fs.existsSync(dbPath)) {
      resolve({ ok: false, error: `file db tidak ditemukan: ${dbPath}` })
      return
    }
    const child = spawn("python3", ["-c", USAGE_PY, sessionID, dbPath], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on("data", (d: Buffer) => {
      stdout = (stdout + d.toString()).slice(-1000000)
    })
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000)
    })
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({ ok: false, error: `python3 tidak bisa dijalankan: ${err.message}` })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      const lines = stdout.trim().split("\n").filter(Boolean)
      const last = lines[lines.length - 1]
      if (last) {
        try {
          const parsed = JSON.parse(last) as { ok?: unknown; error?: unknown } & Partial<UsageData>
          if (parsed.ok === true && Array.isArray(parsed.perModel)) {
            resolve({
              ok: true,
              data: {
                aggregate: parsed.aggregate ?? null,
                perModel: parsed.perModel,
                assistantMessages: typeof parsed.assistantMessages === "number" ? parsed.assistantMessages : 0,
                assistantWithTokens: typeof parsed.assistantWithTokens === "number" ? parsed.assistantWithTokens : 0,
              },
            })
            return
          }
          resolve({ ok: false, error: typeof parsed.error === "string" ? parsed.error : "laporan usage gagal" })
          return
        } catch {}
      }
      resolve({
        ok: false,
        error: `script usage keluar tanpa JSON (exit ${code})${stderr.trim() ? ` — ${stderr.trim().split("\n").slice(-2).join(" | ").slice(0, 300)}` : ""}`,
      })
    })
  })
}

function fmtNum(n: number): string {
  const v = Number.isFinite(n) ? Math.trunc(n) : 0
  const sign = v < 0 ? "-" : ""
  return sign + String(Math.abs(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")
}

function fmtCost(n: number): string {
  return `USD ${(Number.isFinite(n) ? n : 0).toFixed(6)}`
}

/** Rasio cache-hit tercatat: cache_read / (input + cache_read). Null bila penyebut 0. */
export function cacheHitRatio(a: Pick<UsageAggregate, "input" | "cacheRead">): number | null {
  const denom = a.input + a.cacheRead
  return denom > 0 ? a.cacheRead / denom : null
}

function fmtPct(ratio: number | null): string {
  return ratio === null ? "— (input+cache_read = 0)" : `${(ratio * 100).toFixed(1).replace(".", ",")}%`
}

/** Laporan teks berlabel sumber: agregat server vs agregasi per model. Murni (tanpa IO) agar bisa diuji. */
export function formatUsageReport(sessionID: string, data: UsageData): string {
  const lines: string[] = [
    `Pemakaian tercatat — sesi ${sessionID} (opencode.db read-only)`,
    "Semua angka tercatat server/provider, bukan estimasi divisor OTF.",
  ]
  if (data.aggregate) {
    const a = data.aggregate
    lines.push(
      `[agregat server session_v2] input ${fmtNum(a.input)} | output ${fmtNum(a.output)} | reasoning ${fmtNum(a.reasoning)} | cache_read ${fmtNum(a.cacheRead)} | cache_write ${fmtNum(a.cacheWrite)} | cost ${fmtCost(a.cost)}`,
    )
    lines.push(`cache-hit cache_read/(input+cache_read): ${fmtPct(cacheHitRatio(a))}`)
  } else {
    lines.push("[agregat server session_v2] sesi tidak ditemukan di session_v2")
  }
  lines.push(
    `[per model: agregasi ${fmtNum(data.assistantWithTokens)} pesan assistant bertokens dari ${fmtNum(data.assistantMessages)} pesan assistant]`,
  )
  if (data.perModel.length === 0) {
    lines.push("- (tidak ada pesan assistant bertokens untuk sesi ini)")
  } else {
    for (const m of data.perModel) {
      lines.push(
        `- ${m.provider}/${m.model} — ${fmtNum(m.calls)} panggilan; input ${fmtNum(m.input)}; output ${fmtNum(m.output)}; reasoning ${fmtNum(m.reasoning)}; cache_read ${fmtNum(m.cacheRead)}; cache_write ${fmtNum(m.cacheWrite)}; cost ${fmtCost(m.cost)}`,
      )
    }
  }
  return lines.join("\n")
}
