# Referensi tool terdaftar (generate)

> FILE INI DIGENERATE — jangan edit manual.
> Sumber kebenaran: registrasi tool di `src/index.ts` (`editor.add`).
> Regenerasi: `npm run docs:gen`. Pemeriksaan drift di CI: `npm run docs:check`.

Total tool terdaftar: 3.

## Daftar

| Tool | Deskripsi |
|---|---|
| `otf_fetch` | Fetch one window (fromLine, count up to 200 lines / 16K chars) of a full tool output previously compressed by OTF and stored locally under a… |
| `otf_resume` | List locally stored full outputs for this session (id, bytes, lines, saved time) plus a compact state block under 2,048 chars. Nothing is pu… |
| `otf_search` | Search this session's locally stored full tool outputs (case-insensitive substring) and return only matching ref ids, line numbers, and shor… |

## `otf_fetch`

Fetch one window (fromLine, count up to 200 lines / 16K chars) of a full tool output previously compressed by OTF and stored locally under an otf-ref:<id> pointer. Use only when you need that specific slice; omit sessionID for the most recent session.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `id` | string | ya | Ref id from [otf-ref:<id>] in a compressed footer (or otf_resume listing) |
| `fromLine` | integer |  | First line to return, 1-based (default 1) |
| `count` | integer |  | Lines to return (default 50) |
| `sessionID` | string |  | Owning session (default: most recent active session) |

Output (properti teratas): `ok`, `id`, `error`

## `otf_resume`

List locally stored full outputs for this session (id, bytes, lines, saved time) plus a compact state block under 2,048 chars. Nothing is pushed into context beyond this listing — use otf_fetch windows for content.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `sessionID` | string |  | Owning session (default: most recent active session) |
| `limit` | integer |  | Max entries to list (default 20) |

Output (properti teratas): `ok`, `sessionID`, `stored`, `error`

## `otf_search`

Search this session's locally stored full tool outputs (case-insensitive substring) and return only matching ref ids, line numbers, and short snippets. Bounded: newest 100 stored files, 8 MB read budget, at most 20 matches. Use otf_fetch on a returned id for the full window around a match; omit sessionID for the most recent session.

Input:

| Nama | Tipe | Wajib | Keterangan |
|---|---|---|---|
| `query` | string | ya | Keyword/phrase to find in stored outputs |
| `limit` | integer |  | Max matches to return (default 10) |
| `sessionID` | string |  | Owning session (default: most recent active session) |

Output (properti teratas): `ok`, `sessionID`, `query`, `error`
