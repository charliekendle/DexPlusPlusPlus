// End-to-end check of the MCP server with a fake Dex client standing in for the
// Roblox side: spawns index.js over stdio, dials its WebSocket, answers commands
// with canned frames, and asserts the rendered tool output.
//
//   node selftest.js
//
// This exercises the JS half only. The Lua module needs a real executor.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";

const PORT = 7299;

const inst = (handle, cls, name, path, childCount = 0, isScript = false) => ({
	handle,
	class: cls,
	name,
	path,
	childCount,
	isScript,
});

const RESPONSES = {
	info: () => ({
		dexVersion: "3.0",
		executor: "FakeExecutor",
		elevated: false,
		placeId: 123456,
		jobId: "job-abc",
		gameId: 999,
		localPlayer: "TestPlayer",
		decompiler: { available: true, usingFallback: true, fallback: "Konstant" },
		caps: { decompile: false, getscriptbytecode: true, saveinstance: true, writefile: true },
		missingEnv: ["setfflag"],
	}),
	root: () => inst(1, "DataModel", "Game", "game", 12),
	describe: () => inst(7, "Model", "Rig", "game.Workspace.Rig", 3),
	children: () => ({
		children: [
			inst(2, "Part", "Baseplate", "game.Workspace.Baseplate"),
			inst(3, "Model", "Rig", "game.Workspace.Rig", 3),
		],
		total: 5,
		offset: 0,
		returned: 2,
		truncated: true,
	}),
	tree: () => ({
		tree: {
			...inst(1, "DataModel", "Game", "game", 2),
			children: [
				{ ...inst(4, "Workspace", "Workspace", "game.Workspace", 9), collapsed: true },
				inst(5, "Players", "Players", "game:GetService(\"Players\")", 1),
			],
		},
		nodesReturned: 2,
		truncated: false,
	}),
	find: () => ({
		results: [inst(9, "RemoteEvent", "BuyPet", "game.ReplicatedStorage.BuyPet")],
		scanned: 4210,
		truncated: false,
	}),
	properties: () => ({
		instance: inst(2, "Part", "Baseplate", "game.Workspace.Baseplate"),
		properties: [
			{
				name: "Position",
				category: "Data",
				valueType: "Vector3",
				readOnly: false,
				hidden: false,
				readable: true,
				value: { __t: "Vector3", x: 0, y: 0.5, z: 0 },
			},
			{
				name: "Material",
				category: "Appearance",
				readOnly: false,
				hidden: false,
				readable: true,
				value: { __t: "EnumItem", enum: "Enum.Material", name: "Plastic", value: 256 },
			},
			{
				name: "Color",
				category: "Appearance",
				readOnly: false,
				hidden: false,
				readable: true,
				value: { __t: "Color3", r: 1, g: 0, b: 0, hex: "FF0000" },
			},
			{
				name: "BackendData",
				category: "Data",
				readOnly: true,
				hidden: true,
				readable: false,
				error: "not scriptable",
			},
		],
	}),
	source: () => ({
		instance: inst(11, "LocalScript", "Main", "game.StarterPlayer.StarterPlayerScripts.Main", 0, true),
		source: "local a = 1\nprint(a)\n",
		offset: 0,
		returned: 21,
		totalChars: 40,
		truncated: true,
		nextOffset: 21,
		decompileSeconds: 1.25,
	}),
	run: () => ({ output: ["hello", "[warn] careful"], returned: [42], count: 1 }),
	set_property: () => ({ set: true, name: "Transparency", value: 0.5 }),
	call_method: () => ({
		returned: [{ __t: "Instance", handle: 3, class: "Model", name: "Rig", path: "game.Workspace.Rig" }],
		count: 1,
	}),
	selection: () => ({ selection: [inst(3, "Model", "Rig", "game.Workspace.Rig", 3)] }),
};

function startFakeDex() {
	return new Promise((resolve, reject) => {
		const dial = (attempt) => {
			const socket = new WebSocket(`ws://127.0.0.1:${PORT}`);

			socket.on("open", () => {
				socket.send(JSON.stringify({ event: "hello", result: RESPONSES.info() }));
				resolve(socket);
			});

			socket.on("message", (raw) => {
				const frame = JSON.parse(raw.toString());
				const make = RESPONSES[frame.cmd];

				if (!make) {
					socket.send(
						JSON.stringify({
							id: frame.id,
							ok: false,
							code: "UNKNOWN_COMMAND",
							error: `fake Dex has no canned ${frame.cmd}`,
						}),
					);
					return;
				}
				socket.send(JSON.stringify({ id: frame.id, ok: true, result: make(frame.args ?? {}) }));
			});

			socket.on("error", (err) => {
				if (attempt < 25) setTimeout(() => dial(attempt + 1), 200);
				else reject(err);
			});
		};
		dial(0);
	});
}

let failures = 0;

function check(label, body, ...needles) {
	const missing = needles.filter((n) => !body.includes(n));
	if (missing.length) {
		failures++;
		console.error(`FAIL ${label}`);
		for (const n of missing) console.error(`     missing: ${JSON.stringify(n)}`);
		console.error(`     got: ${JSON.stringify(body.slice(0, 400))}`);
	} else {
		console.error(`ok   ${label}`);
	}
}

const transport = new StdioClientTransport({
	command: process.execPath,
	args: ["index.js"],
	env: { ...process.env, DEXPPP_PORT: String(PORT) },
	stderr: "ignore",
});

const client = new Client({ name: "selftest", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.error(`\n${tools.length} tools registered\n`);

const bad = tools.filter((t) => !t.description || !t.inputSchema);
if (bad.length) {
	failures++;
	console.error(`FAIL ${bad.length} tool(s) missing description or schema`);
}

const dex = await startFakeDex();
await new Promise((r) => setTimeout(r, 200));

const call = async (name, args = {}) => {
	const res = await client.callTool({ name, arguments: args });
	return { text: res.content.map((c) => c.text).join("\n"), isError: res.isError === true };
};

let r;

r = await call("dex_info");
check("dex_info", r.text, "Dex++ 3.0 on FakeExecutor", "place 123456", "available via fallback Konstant", "yes  saveinstance", "no   decompile");

r = await call("dex_root");
check("dex_root", r.text, "handle:   #1", "class:    DataModel", "children: 12");

r = await call("dex_children", { ref: 1 });
check("dex_children", r.text, "2 of 5 children", "more remain, page with offset 2", '#2 Part "Baseplate"', '#3 Model "Rig" (3 children)');

r = await call("dex_tree", { ref: 1, depth: 2 });
check("dex_tree", r.text, '#1 DataModel "Game"', '  #4 Workspace "Workspace" (9 children) [collapsed]', '  #5 Players "Players"');

r = await call("dex_find", { query: "pet" });
check("dex_find", r.text, "1 match(es) after scanning 4210", '#9 RemoteEvent "BuyPet"', "game.ReplicatedStorage.BuyPet");

r = await call("dex_properties", { ref: 2 });
check("dex_properties", r.text, "[Appearance]", "Material = Enum.Material.Plastic", "Color = Color3(#FF0000)", "[Data]", "Position = Vector3(0, 0.5, 0)", "BackendData = <unreadable: not scriptable>  -- read-only, hidden");

r = await call("dex_source", { ref: 11 });
check("dex_source", r.text, "-- game.StarterPlayer.StarterPlayerScripts.Main  (LocalScript)", "chars 0-21 of 40", "decompiled in 1.25s", "truncated; continue with offset 21", "local a = 1");

r = await call("dex_set_property", { ref: 2, name: "Transparency", value: 0.5 });
check("dex_set_property", r.text, "set Transparency = 0.5");

r = await call("dex_call_method", { ref: 1, method: "FindFirstChild", args: ["Rig"] });
check("dex_call_method", r.text, '[1] #3 Model("Rig")');

r = await call("dex_selection");
check("dex_selection", r.text, '#3 Model "Rig"', "game.Workspace.Rig");

r = await call("dex_run", { source: "return 42" });
check("dex_run", r.text, "output:", "hello", "[warn] careful", "returned:", "[1] 42");

// An unknown command must surface as a tool error carrying Dex's code.
r = await call("dex_script_hash", { ref: 11 });
check("dex_script_hash error path", r.text, "UNKNOWN_COMMAND", "fake Dex has no canned script_hash");
if (!r.isError) {
	failures++;
	console.error("FAIL error path did not set isError");
}

// With Dex gone, tools must explain how to reconnect rather than hang.
dex.close();
await new Promise((res) => setTimeout(res, 300));
r = await call("dex_root");
check("disconnected guidance", r.text, "No Dex client is connected", "Apps.MCP.Connect()");

await client.close();

console.error(failures ? `\n${failures} failure(s)\n` : "\nall checks passed\n");
process.exit(failures ? 1 : 0);
