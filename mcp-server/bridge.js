import { WebSocketServer } from "ws";

const DEFAULT_PORT = 7212;
const DEFAULT_TIMEOUT = 60000;

// One Dex client at a time. A fresh connection replaces the old one, because a
// rejoin or a Dex reinit produces a new socket while the stale one may linger.
export class DexBridge {
	constructor({ port = DEFAULT_PORT, timeout = DEFAULT_TIMEOUT } = {}) {
		this.port = port;
		this.timeout = timeout;
		this.client = null;
		this.hello = null;
		this.nextId = 1;
		this.pending = new Map();
		this.wss = null;
	}

	listen() {
		this.wss = new WebSocketServer({ host: "127.0.0.1", port: this.port });

		this.wss.on("connection", (socket) => {
			if (this.client) {
				this.log("a second Dex connected; dropping the previous one");
				try {
					this.client.close();
				} catch {
					// the old socket may already be half-dead
				}
			}

			this.client = socket;
			this.log("Dex connected");

			socket.on("message", (raw) => this.onMessage(raw.toString()));

			socket.on("close", () => {
				if (this.client === socket) {
					this.client = null;
					this.hello = null;
					this.log("Dex disconnected");
				}
				this.rejectAll("Dex disconnected before replying");
			});

			socket.on("error", (err) => this.log(`socket error: ${err.message}`));
		});

		this.wss.on("error", (err) => {
			if (err.code === "EADDRINUSE") {
				this.log(`port ${this.port} is already in use — another bridge is probably running`);
			} else {
				this.log(`server error: ${err.message}`);
			}
		});

		this.log(`listening on ws://127.0.0.1:${this.port}`);
		return this;
	}

	log(message) {
		// stdout is the MCP channel; diagnostics must go to stderr.
		process.stderr.write(`[dexppp-mcp] ${message}\n`);
	}

	onMessage(raw) {
		let frame;
		try {
			frame = JSON.parse(raw);
		} catch {
			this.log("dropped a non-JSON frame from Dex");
			return;
		}

		if (frame.event === "hello") {
			this.hello = frame.result ?? null;
			this.log(`handshake: Dex ${this.hello?.dexVersion ?? "?"} on ${this.hello?.executor ?? "?"}`);
			return;
		}

		const waiting = this.pending.get(frame.id);
		if (!waiting) return;

		this.pending.delete(frame.id);
		clearTimeout(waiting.timer);

		if (frame.ok) {
			waiting.resolve(frame.result);
		} else {
			const err = new Error(frame.error ?? "unknown Dex error");
			err.code = frame.code ?? "ERROR";
			waiting.reject(err);
		}
	}

	rejectAll(reason) {
		for (const [, waiting] of this.pending) {
			clearTimeout(waiting.timer);
			waiting.reject(new Error(reason));
		}
		this.pending.clear();
	}

	get connected() {
		return this.client !== null && this.client.readyState === 1;
	}

	call(cmd, args = {}, { timeout = this.timeout } = {}) {
		if (!this.connected) {
			return Promise.reject(
				new Error(
					"No Dex client is connected. Run Dex++ in the Roblox client — it dials " +
						`ws://127.0.0.1:${this.port} on startup. If it is already open, run ` +
						"Apps.MCP.Connect() from the Dex console.",
				),
			);
		}

		const id = this.nextId++;

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Dex did not answer ${cmd} within ${timeout}ms`));
			}, timeout);

			this.pending.set(id, { resolve, reject, timer });
			this.client.send(JSON.stringify({ id, cmd, args }));
		});
	}

	close() {
		this.rejectAll("bridge shutting down");
		if (this.client) this.client.close();
		if (this.wss) this.wss.close();
	}
}

export { DEFAULT_PORT, DEFAULT_TIMEOUT };
