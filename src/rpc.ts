import { Rpc } from "@opencode/plugin/rpc"

// Kontrak RPC OTF: server part mengekspos statistik kompresi, TUI part
// membacanya untuk penanda di footer dan perintah /otf.
export const OtfRpc = Rpc.define({
  id: "otf",
  methods: {
    stats: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session bucket to read (default: most recently active session)" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          mode: { type: "string" },
          compressed: { type: "number" },
          beforeChars: { type: "number" },
          afterChars: { type: "number" },
          savedPercent: { type: "number" },
          lastReason: { type: "string" },
          sessionID: { type: "string" },
          byTool: {
            type: "array",
            items: { type: "object", additionalProperties: true },
            description: "Per-tool compression counters, largest retained output first (max 8)",
          },
        },
        required: ["enabled", "mode", "compressed", "beforeChars", "afterChars", "savedPercent", "lastReason", "sessionID"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          compressed: { type: "number" },
          savedPercent: { type: "number" },
          sessionID: { type: "string" },
        },
        required: ["compressed", "savedPercent", "sessionID"],
        additionalProperties: false,
      },
    },
  },
})

export interface OtfStats {
  enabled: boolean
  mode: string
  compressed: number
  beforeChars: number
  afterChars: number
  savedPercent: number
  lastReason: string
  sessionID: string
  byTool?: Array<{ tool: string; count: number; beforeChars: number; afterChars: number }>
}
