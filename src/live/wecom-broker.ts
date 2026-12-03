import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type {
	BaseMessage,
	EventMessage,
	ReplyFeedback,
	SendMsgBody,
	TemplateCard,
	WeComMediaType,
	WelcomeReplyBody,
	WsFrame,
	WsFrameHeaders,
} from "@wecom/aibot-node-sdk";
import type { WecomAccountConfig } from "../core/config-types.js";
import { acquireChatLock, releaseChatLock } from "../log.js";
import { readLocalAttachment } from "./common.js";
import { connectWecomClient, createWecomClient } from "./wecom-client.js";

export type WecomFrame = WsFrame<BaseMessage | EventMessage>;
export type WecomOperation =
	| { type: "push"; chatId: string; body: SendMsgBody }
	| {
			type: "stream";
			imagePaths?: string[];
			frame: WsFrameHeaders;
			streamId: string;
			content: string;
			done: boolean;
			feedback?: ReplyFeedback;
	  }
	| { type: "welcome"; frame: WsFrameHeaders; body: WelcomeReplyBody }
	| {
			type: "card";
			frame: WsFrameHeaders;
			card: TemplateCard;
			update?: boolean;
			userIds?: string[];
			feedback?: ReplyFeedback;
			stream?: { id: string; content: string };
	  }
	| { type: "media"; frame?: WsFrameHeaders; chatId: string; path: string; mediaType: WeComMediaType };

type Packet =
	| { type: "ready" }
	| { type: "event"; frame: WecomFrame }
	| { type: "error"; message: string }
	| { type: "request"; id: string; operation: WecomOperation }
	| { type: "response"; id: string; frame?: WsFrame; error?: string; errorCode?: number };

export class WecomRejection extends Error {
	constructor(
		message: string,
		readonly code: number,
	) {
		super(message);
	}
}

function write(socket: Socket, packet: Packet): void {
	if (!socket.destroyed) socket.write(`${JSON.stringify(packet)}\n`);
}

function read(socket: Socket, onPacket: (packet: Packet) => void): void {
	const lines = createInterface({ input: socket, crlfDelay: Infinity });
	lines.on("error", () => socket.destroy());
	lines.on("line", (line) => {
		try {
			onPacket(JSON.parse(line) as Packet);
		} catch {
			socket.destroy();
		}
	});
}

function errorMessage(error: unknown): string {
	if (error && typeof error === "object" && "errmsg" in error && typeof error.errmsg === "string") {
		return error.errmsg;
	}
	return error instanceof Error ? error.message : String(error);
}

async function dial(path: string): Promise<Socket | undefined> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		socket.once("connect", () => resolve(socket));
		socket.once("error", (error: NodeJS.ErrnoException) => {
			socket.destroy();
			if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
			else reject(error);
		});
	});
}

async function startBroker(path: string, lockPath: string, account: WecomAccountConfig): Promise<void> {
	await unlink(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	const client = createWecomClient(account);
	const peers = new Set<Socket>();
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let closed = false;
	let ready = false;
	let everReady = false;
	let failure: string | undefined;

	const broadcast = (packet: Packet) => {
		for (const peer of peers) write(peer, packet);
	};
	const server = createServer((socket) => {
		clearTimeout(idleTimer);
		peers.add(socket);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			peers.delete(socket);
			if (peers.size === 0 && !closed) idleTimer = setTimeout(() => void stop(), 1000);
		});
		if (ready) write(socket, { type: "ready" });
		if (failure) write(socket, { type: "error", message: failure });
		read(socket, (packet) => {
			if (packet.type !== "request") return;
			void execute(packet.operation).then(
				(frame) => write(socket, { type: "response", id: packet.id, frame }),
				(error: unknown) => {
					const errorCode =
						error && typeof error === "object" && "errcode" in error && typeof error.errcode === "number"
							? error.errcode
							: undefined;
					write(socket, { type: "response", id: packet.id, error: errorMessage(error), errorCode });
				},
			);
		});
	});

	async function execute(operation: WecomOperation): Promise<WsFrame> {
		if (!ready) throw new Error("WeCom gateway is not authenticated");
		switch (operation.type) {
			case "push":
				return client.sendMessage(operation.chatId, operation.body);
			case "stream": {
				const images = [];
				for (const path of operation.imagePaths || []) {
					const { data } = await readLocalAttachment(path);
					images.push({
						msgtype: "image" as const,
						image: { base64: Buffer.from(data).toString("base64"), md5: createHash("md5").update(data).digest("hex") },
					});
				}
				return client.replyStream(
					operation.frame,
					operation.streamId,
					operation.content,
					operation.done,
					images.length > 0 ? images : undefined,
					operation.feedback,
				);
			}
			case "welcome":
				return client.replyWelcome(operation.frame, operation.body);
			case "card":
				if (operation.stream) {
					return client.replyStreamWithCard(operation.frame, operation.stream.id, operation.stream.content, true, {
						templateCard: operation.card,
						cardFeedback: operation.feedback,
					});
				}
				return operation.update
					? client.updateTemplateCard(operation.frame, operation.card, operation.userIds)
					: client.replyTemplateCard(operation.frame, operation.card, operation.feedback);
			case "media": {
				const file = await readLocalAttachment(operation.path);
				const { media_id } = await client.uploadMedia(Buffer.from(file.data), {
					type: operation.mediaType,
					filename: file.name,
				});
				return operation.frame
					? client.replyMedia(operation.frame, operation.mediaType, media_id)
					: client.sendMediaMessage(operation.chatId, operation.mediaType, media_id);
			}
		}
	}

	async function stop() {
		if (closed) return;
		closed = true;
		clearTimeout(idleTimer);
		client.disconnect();
		for (const socket of peers) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await releaseChatLock(lockPath);
	}

	client.on("message", (frame) => broadcast({ type: "event", frame }));
	client.on("event", (frame) => broadcast({ type: "event", frame }));
	client.on("disconnected", () => {
		ready = false;
	});
	client.on("authenticated", () => {
		everReady = true;
		ready = true;
		failure = undefined;
		broadcast({ type: "ready" });
	});
	client.on("error", (error) => {
		const message = errorMessage(error);
		if (!everReady) failure = message;
		broadcast({ type: "error", message });
	});
	client.on("event.disconnected_event", () => {
		ready = false;
		failure = "Another connection replaced the WeCom bot connection. Disconnect it and reconnect pi-chat.";
		broadcast({ type: "error", message: failure });
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => {
			server.off("error", reject);
			resolve();
		});
	});
	idleTimer = setTimeout(() => void stop(), 5000);
	void connectWecomClient(client).catch((error) => {
		failure = errorMessage(error);
		broadcast({ type: "error", message: failure });
		if (!everReady) void stop().catch(() => undefined);
	});
}

export async function openWecomBroker(
	accountDir: string,
	account: WecomAccountConfig,
	onEvent: (frame: WecomFrame) => void,
	onError: (error: Error) => void,
	onClose: () => void,
) {
	const namespace = createHash("sha256").update(accountDir).digest("hex").slice(0, 20);
	const root = join(tmpdir(), `pi-chat-wecom-${namespace}`);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const stats = await lstat(root);
	if (!stats.isDirectory() || stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) {
		throw new Error("The WeCom gateway directory must belong to the current user and have mode 0700");
	}
	const path = join(root, "gateway.sock");
	const lockPath = join(accountDir, ".wecom-gateway.lock");
	let socket = await dial(path);
	if (!socket) {
		let ownsLock = false;
		try {
			await acquireChatLock(lockPath, `pi-chat-${process.pid}-${randomUUID()}`);
			ownsLock = true;
		} catch (error) {
			// Another worker may own the lock and still be opening the socket.
			for (let attempt = 0; attempt < 20 && !socket; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				socket = await dial(path);
			}
			if (!socket) throw error;
		}
		if (ownsLock) {
			try {
				await startBroker(path, lockPath, account);
			} catch (error) {
				await releaseChatLock(lockPath);
				throw error;
			}
			socket = await dial(path);
		}
	}
	if (!socket) throw new Error("Could not connect to the local WeCom gateway");

	const peer = socket;
	const pending = new Map<
		string,
		{
			resolve: (frame: WsFrame) => void;
			reject: (error: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();
	let active = false;
	let closed = false;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			peer.destroy();
			reject(new Error("Timed out waiting for WeCom gateway authentication"));
		}, 16000);
		peer.on("close", () => {
			clearTimeout(timer);
			const error = new Error("Local WeCom gateway disconnected");
			reject(error);
			for (const request of pending.values()) {
				clearTimeout(request.timer);
				request.reject(error);
			}
			pending.clear();
			if (active && !closed) onClose();
		});
		read(peer, (packet) => {
			if (packet.type === "ready") {
				clearTimeout(timer);
				active = true;
				resolve();
			} else if (packet.type === "event" && active) {
				onEvent(packet.frame);
			} else if (packet.type === "error") {
				const error = new Error(packet.message);
				if (active) onError(error);
				else {
					peer.destroy();
					reject(error);
				}
			} else if (packet.type === "response") {
				const request = pending.get(packet.id);
				if (request) clearTimeout(request.timer);
				pending.delete(packet.id);
				if (packet.frame) request?.resolve(packet.frame);
				else {
					const message = packet.error || "WeCom gateway request failed";
					request?.reject(
						packet.errorCode === undefined ? new Error(message) : new WecomRejection(message, packet.errorCode),
					);
				}
			}
		});
	});
	return {
		close() {
			closed = true;
			peer.destroy();
		},
		request(operation: WecomOperation): Promise<WsFrame> {
			if (peer.destroyed) return Promise.reject(new Error("Local WeCom gateway is disconnected"));
			return new Promise((resolve, reject) => {
				const id = randomUUID();
				const timer = setTimeout(
					() => {
						pending.delete(id);
						reject(new Error("WeCom gateway request timed out"));
					},
					operation.type === "media" ? 120000 : 15000,
				);
				pending.set(id, { resolve, reject, timer });
				write(peer, { type: "request", id, operation });
			});
		},
	};
}
