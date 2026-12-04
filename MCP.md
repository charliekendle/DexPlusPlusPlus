# Dex++ MCP integration

Exposes the whole of Dex++ to an MCP client, so a model can walk the instance
tree, read and write properties, decompile scripts, drive the explorer UI and
run Luau — all against a live Roblox client.

Nothing about the existing Dex++ feature set changes. This adds one module.

## Shape

```
Roblox client                        your machine
┌──────────────────────┐             ┌────────────────────────┐
│ Dex++  (out.lua)     │             │ mcp-server/            │
│  modules/MCP.lua ────┼── ws ──────▶│  bridge.js  :7212      │
│   handle table       │  JSON       │  index.js   stdio MCP  │
│   command dispatch   │  frames     └───────────┬────────────┘
│   reuses env/Explorer│                         │
└──────────────────────┘                         ▼
                                           MCP client
```

Dex dials out to `ws://127.0.0.1:7212`; the server listens. That direction
matters — executors can open WebSockets but cannot accept them.

Instances cross the wire as **handles**: small integers minted on first mention.
Every tool takes either a handle or a Luau path string (`game.Workspace.Model`).
Handles are weakly held on the Lua side, so a destroyed instance reports
`STALE_HANDLE` instead of silently resolving to whatever reused the slot.

## Build

```powershell
py build.py
```

Produces `out.lua` with `modules/MCP.lua` embedded — `build.py` picks up
anything in `modules/`, so there was no build change.

## Run

Start the server first; Dex retries three times on startup, then gives up.

```powershell
cd mcp-server; npm install
```

```powershell
node mcp-server/index.js
```

Then load `out.lua` in the executor as usual and ask for the bridge:

```lua
DexMCP()        -- or DexMCP(7212) to override the port
```

MCP is **opt-in**. It is not in `Main.ModuleList`, so nothing of it loads or
runs unless you call `DexMCP()` — Dex's startup path is byte-identical to stock
without it. On connect you will see:

```
[dexppp-mcp] Dex connected
[dexppp-mcp] handshake: Dex 3.0 on <executor>
```

To reconnect after a drop, call `DexMCP()` again.

### Wiring it to a client

`.mcp.json` in whatever project you want to drive it from:

```json
{
  "mcpServers": {
    "dexppp": {
      "command": "node",
      "args": ["D:/path/to/DexPlusPlusPlus/mcp-server/index.js"],
      "env": { "DEXPPP_PORT": "7212" }
    }
  }
}
```

Port is set in two places and they must agree: `DEXPPP_PORT` here, and the
argument to `DexMCP(port)` (default 7212).

## Tools

29 of them. `dex_info` first — it reports which executor capabilities exist, so
you know what will work before you try it.

| | |
|---|---|
| **session** | `dex_info` `dex_commands` `dex_log` |
| **tree** | `dex_root` `dex_describe` `dex_children` `dex_tree` `dex_find` |
| **hidden** | `dex_nil_instances` `dex_loaded_modules` `dex_running_scripts` |
| **properties** | `dex_properties` `dex_set_property` `dex_attributes` `dex_set_attribute` `dex_call_method` |
| **scripts** | `dex_source` `dex_bytecode` `dex_dump_functions` `dex_script_hash` |
| **output** | `dex_copy` `dex_save_script` `dex_write_file` `dex_save_instance` |
| **Dex UI** | `dex_selection` `dex_set_selection` `dex_view` `dex_view_script` |
| **escape hatch** | `dex_run` |

Reading is paginated throughout, because the alternative is a 40 MB tool result:

- `dex_children` pages with `limit`/`offset`
- `dex_tree` is depth- and node-budgeted (default depth 2, 200 nodes)
- `dex_source` slices by character and hands back `nextOffset`

`dex_loaded_modules` is usually the fastest route into a game's actual logic —
it lists the ModuleScripts the client really required, not every module present.

### Writing values

Primitives go as plain JSON. Roblox types use a tagged object:

```json
{"__t": "Vector3", "x": 0, "y": 5, "z": 0}
{"__t": "Color3", "hex": "ff0000"}
{"__t": "EnumItem", "enum": "Enum.Material", "name": "Neon"}
{"__t": "UDim2", "x": {"scale": 1, "offset": 0}, "y": {"scale": 0, "offset": 40}}
{"__t": "Instance", "handle": 12}
```

The same encoding comes back out of `dex_properties`, rendered as Luau-ish text
(`Vector3(0, 5, 0)`) rather than raw JSON.

## What it cannot do

- **Server-side anything.** Dex runs in the client and sees the client's
  replicated view. Server `Script`s do not decompile from here — that is a hard
  limit, not a flaky call. `dex_source` says so explicitly rather than retrying.
- **Decompile without executor support.** Needs `decompile`, or
  `getscriptbytecode` for the Konstant/Shiny/Advanced fallbacks. `dex_info`
  tells you which you have.
- **Work without WebSocket support** in the executor. There is no HTTP polling
  fallback.

## Testing

```powershell
cd mcp-server; npm run selftest
```

Spawns the server, stands a fake Dex client in front of it, and asserts the
rendered output of 13 paths including the error and disconnected cases. This
covers the JS half only.

The Lua module parses clean under a strict Lua 5.3 parser and uses no
Luau-only syntax, but **it has not been run against a real executor** — that
needs a Roblox client, which is the one thing a test harness cannot fake.

## Merging upstream

```powershell
git fetch upstream; git merge upstream/main
```

The integration is one new file plus six small edits in `main.lua` (locals,
`ModuleList`, a `Settings.MCP` block, two app-table entries, one `MCP.Init()`
call), so upstream merges should stay cheap.

Note `Main.GitName` still points at `AZYsGithub` — the Advanced Decompiler
fallback is fetched from that account, so changing it will break that
decompiler.

## Safety

`dex_run` executes arbitrary Luau with the executor's full privileges in a live
game, and `dex_set_property` / `dex_call_method` mutate real state. The module
logs every command it receives; `dex_log` or `Apps.MCP.Log` shows what actually
ran.
