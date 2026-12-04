#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { DexBridge, DEFAULT_PORT } from "./bridge.js";
import * as render from "./render.js";

const port = Number(process.env.DEXPPP_PORT ?? DEFAULT_PORT);
const bridge = new DexBridge({ port }).listen();

const server = new McpServer({ name: "dexppp", version: "1.0.0" });

const ref = z
	.union([z.number().int(), z.string()])
	.describe(
		'An instance handle from an earlier result (e.g. 42), or a Luau path string such as ' +
			'"game.Workspace.Model" or \'game:GetService("Players")\'. Handles are stable while the ' +
			"instance is alive; prefer them over paths once you have one.",
	);

const text = (body) => ({ content: [{ type: "text", text: body }] });

// Dex errors are already human-readable; surfacing them as isError lets the
// model see the code (NO_DECOMPILER, STALE_HANDLE, ...) and adjust.
function tool(name, description, shape, handler) {
	server.registerTool(name, { description, inputSchema: shape }, async (args) => {
		try {
			return text(await handler(args ?? {}));
		} catch (err) {
			const code = err.code ? `${err.code}: ` : "";
			return { content: [{ type: "text", text: `${code}${err.message}` }], isError: true };
		}
	});
}

/* ---------------------------------------------------------------- session */

tool(
	"dex_info",
	"Report the connected Dex++ client: version, executor, place/job id, whether a decompiler " +
		"is available, and which executor capabilities exist. Call this first — the capability list " +
		"tells you which other tools will work in this executor.",
	{},
	async () => {
		const info = await bridge.call("info");
		const caps = Object.entries(info.caps)
			.map(([k, v]) => `  ${v ? "yes" : "no "}  ${k}`)
			.join("\n");
		return [
			`Dex++ ${info.dexVersion} on ${info.executor}${info.elevated ? " (elevated)" : ""}`,
			`place ${info.placeId}  game ${info.gameId}  job ${info.jobId}`,
			`local player: ${info.localPlayer ?? "none"}`,
			"",
			`decompiler: ${info.decompiler.available ? "available" : "UNAVAILABLE"}` +
				(info.decompiler.usingFallback ? ` via fallback ${info.decompiler.fallback}` : ""),
			"",
			"capabilities:",
			caps,
			"",
			"Note: Dex runs client-side. You see the client's replicated view of the data model, " +
				"not the server's — server Scripts and server-only instances are not visible.",
		].join("\n");
	},
);

tool(
	"dex_commands",
	"List the raw command names the Dex++ MCP module accepts. Diagnostic — use when a tool " +
		"reports UNKNOWN_COMMAND to check the Lua module and this server are the same version.",
	{},
	async () => {
		const { commands } = await bridge.call("commands");
		return commands.join("\n");
	},
);

tool(
	"dex_log",
	"Show the Dex++ side's recent command log. Use to confirm what actually reached the client.",
	{ limit: z.number().int().min(1).max(200).optional() },
	async ({ limit }) => {
		const { log } = await bridge.call("log", { limit });
		return log.length ? log.join("\n") : "(log empty)";
	},
);

/* ------------------------------------------------------------------- tree */

tool(
	"dex_root",
	"Get a handle for the DataModel (game). The entry point for exploring.",
	{},
	async () => render.instanceBlock(await bridge.call("root")),
);

tool(
	"dex_describe",
	"Describe one instance: handle, class, name, full path, child count, and whether it is a " +
		"script you can decompile.",
	{ ref },
	async (args) => render.instanceBlock(await bridge.call("describe", args)),
);

tool(
	"dex_children",
	"List an instance's direct children, paginated. Prefer this over dex_tree when a container " +
		"is large — it will not blow up on a Workspace with thousands of parts.",
	{
		ref,
		class: z
			.string()
			.optional()
			.describe('Only children passing IsA(class), e.g. "BasePart" or "LocalScript".'),
		limit: z.number().int().min(1).max(1000).optional().describe("Default 200."),
		offset: z.number().int().min(0).optional().describe("Skip this many matches, for paging."),
	},
	async (args) => {
		const r = await bridge.call("children", args);
		const header =
			`${r.returned} of ${r.total} children (offset ${r.offset})` +
			(r.truncated ? ` — more remain, page with offset ${r.offset + r.returned}` : "");
		if (!r.children.length) return `${header}\n(none)`;
		return [header, "", ...r.children.map((c) => render.instanceLine(c))].join("\n");
	},
);

tool(
	"dex_tree",
	"Print a nested subtree as indented text. Depth- and node-budgeted, so it is safe to point " +
		"at a big container. Use a small depth first, then drill in with dex_children.",
	{
		ref,
		depth: z.number().int().min(1).max(10).optional().describe("Levels below ref. Default 2."),
		limit: z.number().int().min(1).max(2000).optional().describe("Total node budget. Default 200."),
		class: z.string().optional().describe("Only include children passing IsA(class)."),
	},
	async (args) => {
		const r = await bridge.call("tree", args);
		const body = render.tree(r.tree);
		return r.truncated
			? `${body}\n\n(truncated at ${r.nodesReturned} nodes — raise limit or narrow ref)`
			: body;
	},
);

tool(
	"dex_find",
	"Search descendants by name substring, optionally filtered by class. Walks GetDescendants, " +
		"so scope it with ref on a large place rather than searching from game.",
	{
		query: z.string().describe("Case-insensitive substring of the instance name."),
		ref: ref.optional().describe("Search root. Defaults to game."),
		class: z.string().optional().describe('Only results passing IsA(class), e.g. "RemoteEvent".'),
		limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
		caseSensitive: z.boolean().optional(),
	},
	async (args) => {
		const r = await bridge.call("find", args);
		const header = `${r.results.length} match(es) after scanning ${r.scanned} descendants${
			r.truncated ? " (hit limit)" : ""
		}`;
		if (!r.results.length) return `${header}\n(none)`;
		return [
			header,
			"",
			...r.results.map((inst) => `${render.instanceLine(inst)}\n    ${inst.path ?? ""}`),
		].join("\n");
	},
);

tool(
	"dex_nil_instances",
	"List instances with no parent (destroyed or deliberately orphaned). These are invisible to " +
		"ordinary tree walking and often hold a game's real logic.",
	{ limit: z.number().int().min(1).max(1000).optional() },
	async (args) => {
		const { instances } = await bridge.call("nil_instances", args);
		return instances.length
			? instances.map((i) => render.instanceLine(i)).join("\n")
			: "(no nil instances)";
	},
);

tool(
	"dex_loaded_modules",
	"List ModuleScripts the client has required. The fastest way to find the modules that " +
		"actually run, as opposed to every module present.",
	{ limit: z.number().int().min(1).max(1000).optional() },
	async (args) => {
		const { modules } = await bridge.call("loaded_modules", args);
		return modules.length
			? modules.map((m) => `${render.instanceLine(m)}\n    ${m.path ?? ""}`).join("\n")
			: "(none)";
	},
);

tool(
	"dex_running_scripts",
	"List scripts currently running on the client.",
	{ limit: z.number().int().min(1).max(1000).optional() },
	async (args) => {
		const { scripts } = await bridge.call("running_scripts", args);
		return scripts.length
			? scripts.map((s) => `${render.instanceLine(s)}\n    ${s.path ?? ""}`).join("\n")
			: "(none)";
	},
);

/* ------------------------------------------------------------- properties */

tool(
	"dex_properties",
	"Read every readable property of an instance, grouped by category, using Dex's API dump so " +
		"the list matches what the Properties pane shows.",
	{
		ref,
		includeHidden: z
			.boolean()
			.optional()
			.describe(
				"Also attempt hidden and non-scriptable properties via gethiddenproperty. " +
					"Slower and some will fail.",
			),
	},
	async (args) => render.properties(await bridge.call("properties", args)),
);

tool(
	"dex_set_property",
	"Write one property. Falls back to sethiddenproperty when direct assignment is refused. " +
		"This mutates the live client, so read the value first if you need to restore it.",
	{
		ref,
		name: z.string().describe("Property name, e.g. Transparency."),
		value: z
			.any()
			.describe(
				"A plain JSON value for primitives, or a tagged object for Roblox types: " +
					'{"__t":"Vector3","x":0,"y":5,"z":0}, {"__t":"Color3","hex":"ff0000"}, ' +
					'{"__t":"EnumItem","enum":"Enum.Material","name":"Neon"}, ' +
					'{"__t":"UDim2","x":{"scale":1,"offset":0},"y":{"scale":1,"offset":0}}, ' +
					'{"__t":"Instance","handle":12}.',
			),
	},
	async (args) => {
		const r = await bridge.call("set_property", args);
		return `set ${r.name} = ${render.value(r.value)}`;
	},
);

tool(
	"dex_attributes",
	"Read an instance's attributes.",
	{ ref },
	async (args) => {
		const { attributes } = await bridge.call("attributes", args);
		const entries = Object.entries(attributes);
		return entries.length
			? entries.map(([k, v]) => `${k} = ${render.value(v)}`).join("\n")
			: "(no attributes)";
	},
);

tool(
	"dex_set_attribute",
	"Write one attribute. Takes the same value encoding as dex_set_property.",
	{ ref, name: z.string(), value: z.any() },
	async (args) => {
		const r = await bridge.call("set_attribute", args);
		return `set attribute ${r.name}`;
	},
);

tool(
	"dex_call_method",
	"Call a method on an instance and return its results. Use for GetChildren, FindFirstChild, " +
		"IsA, GetAttributes, Clone, and so on. Side effects are real — this is a live client.",
	{
		ref,
		method: z.string().describe("Method name, e.g. GetFullName."),
		args: z
			.array(z.any())
			.optional()
			.describe("Arguments, each a plain JSON value or a tagged object as in dex_set_property."),
	},
	async (args) => {
		const r = await bridge.call("call_method", args);
		if (!r.count) return "(returned nothing)";
		return r.returned.map((v, i) => `[${i + 1}] ${render.value(v)}`).join("\n");
	},
);

/* ---------------------------------------------------------------- scripts */

tool(
	"dex_source",
	"Decompile a LocalScript, client Script or ModuleScript and return its source, paginated. " +
		"Uses whatever decompiler the executor has, falling back to Konstant/Shiny/Advanced. " +
		"Server-side Scripts cannot be decompiled from a client — that is a hard limit, not an error " +
		"to retry. Large scripts come back in slices; follow nextOffset.",
	{
		ref,
		offset: z.number().int().min(0).optional().describe("Character offset to start at."),
		limit: z
			.number()
			.int()
			.min(1)
			.optional()
			.describe("Max characters to return. Default 60000."),
	},
	async (args) => {
		const r = await bridge.call("source", args, { timeout: 180000 });
		const header =
			`-- ${r.instance.path ?? r.instance.name}  (${r.instance.class})\n` +
			`-- chars ${r.offset}-${r.offset + r.returned} of ${r.totalChars}` +
			`, decompiled in ${r.decompileSeconds}s` +
			(r.truncated ? `\n-- truncated; continue with offset ${r.nextOffset}` : "");
		return `${header}\n\n${r.source}`;
	},
);

tool(
	"dex_bytecode",
	"Get a script's raw bytecode, base64-encoded. For when decompilation fails but you still " +
		"want the chunk.",
	{ ref },
	async (args) => {
		const r = await bridge.call("bytecode", args, { timeout: 120000 });
		return `${r.instance.class} ${r.instance.name}: ${r.rawLength} bytes\n\n${r.base64}`;
	},
);

tool(
	"dex_dump_functions",
	"Dump a script's function/constant information via Dex's script dumper. Useful when a script " +
		"will not decompile cleanly.",
	{ ref },
	async (args) => {
		const r = await bridge.call("dump_functions", args, { timeout: 120000 });
		return render.value(r.dump);
	},
);

tool(
	"dex_script_hash",
	"Get a script's hash, for telling two similar scripts apart or detecting a change.",
	{ ref },
	async (args) => {
		const r = await bridge.call("script_hash", args);
		return r.hash;
	},
);

/* ------------------------------------------------------------------ output */

tool(
	"dex_copy",
	"Put text on the user's clipboard. With ref and no text, copies that instance's path.",
	{ text: z.string().optional(), ref: ref.optional() },
	async (args) => {
		const r = await bridge.call("clipboard", args);
		return `copied ${r.length} characters`;
	},
);

tool(
	"dex_save_script",
	"Decompile a script and write it to a file in the executor's workspace folder.",
	{
		ref,
		path: z.string().optional().describe("Filename. Defaults to the instance's full name + .lua."),
	},
	async (args) => {
		const r = await bridge.call("save_script", args, { timeout: 180000 });
		return `wrote ${r.length} characters to ${r.path}`;
	},
);

tool(
	"dex_write_file",
	"Write arbitrary text to a file in the executor's workspace folder.",
	{ path: z.string(), content: z.string() },
	async (args) => {
		const r = await bridge.call("write_file", args);
		return `wrote ${r.length} characters to ${r.path}`;
	},
);

tool(
	"dex_save_instance",
	"Run saveinstance to dump the place (or a subtree) to an .rbxlx/.rbxmx file. Slow — minutes " +
		"on a large place — and it decompiles scripts as it goes.",
	{
		ref: ref.optional().describe("Subtree to save. Defaults to the whole DataModel."),
		path: z.string().optional().describe("Output filename."),
		options: z
			.record(z.any())
			.optional()
			.describe("saveinstance options, e.g. {\"DecompileTimeout\": 30, \"MaxThreads\": 3}."),
	},
	async (args) => {
		const r = await bridge.call("save_instance", args, { timeout: 900000 });
		return `saved to ${r.path}`;
	},
);

/* ------------------------------------------------------------------- Dex UI */

tool(
	"dex_selection",
	"Read what is currently selected in the Dex explorer — i.e. what the user is looking at.",
	{},
	async () => {
		const { selection } = await bridge.call("selection");
		return selection.length
			? selection.map((i) => `${render.instanceLine(i)}\n    ${i.path ?? ""}`).join("\n")
			: "(nothing selected)";
	},
);

tool(
	"dex_set_selection",
	"Select instances in the Dex explorer and scroll them into view, so the user can see what " +
		"you are talking about.",
	{ refs: z.array(ref).describe("Instances to select.") },
	async (args) => {
		const r = await bridge.call("set_selection", args);
		return `selected ${r.selected} instance(s)`;
	},
);

tool(
	"dex_view",
	"Expand the explorer to an instance and reveal it, without changing the selection.",
	{ ref },
	async (args) => {
		const r = await bridge.call("view", args);
		return `viewing ${render.instanceLine(r.viewing)}`;
	},
);

tool(
	"dex_view_script",
	"Open a script in Dex's script viewer window on the user's screen.",
	{ ref },
	async (args) => {
		const r = await bridge.call("view_script", args);
		return `opened ${r.opened.class} ${r.opened.name} in the script viewer`;
	},
);

/* ---------------------------------------------------------------- escape hatch */

tool(
	"dex_run",
	"Run arbitrary Luau in the Roblox client and return its print output and return values. " +
		"The escape hatch for anything the other tools do not cover. It executes with the " +
		"executor's full privileges in a live game — prefer a specific tool when one fits, and do " +
		"not run code whose effects you have not reasoned through.",
	{
		source: z.string().describe("Luau source. Use return to send values back; print is captured."),
		name: z.string().optional().describe("Chunk name for error messages."),
	},
	async (args) => {
		const r = await bridge.call("run", args, { timeout: 120000 });
		const parts = [];
		if (r.output.length) parts.push(`output:\n${r.output.join("\n")}`);
		if (r.count) {
			parts.push(`returned:\n${r.returned.map((v, i) => `[${i + 1}] ${render.value(v)}`).join("\n")}`);
		}
		return parts.length ? parts.join("\n\n") : "(no output, returned nothing)";
	},
);

/* ------------------------------------------------------------------- start */

const shutdown = () => {
	bridge.close();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await server.connect(new StdioServerTransport());
bridge.log("MCP server ready on stdio");
