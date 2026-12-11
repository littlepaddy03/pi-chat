import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type WebSocket, WebSocketServer } from "ws";
import type { ResolvedConversation, WecomAccountConfig } from "../core/config-types.js";
import type { LiveConnection } from "./types.js";
import { connectWecomLive } from "./wecom.js";

test("WeCom shares an authenticated connection, routes callbacks, reconnects, and sends replies", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-chat-wecom-test-"));
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	const mediaKey = randomBytes(32);
	const cipher = createCipheriv("aes-256-cbc", mediaKey, mediaKey.subarray(0, 16));
	cipher.setAutoPadding(false);
	const media = Buffer.from("fake-image");
	const pad = 32 - (media.length % 32);
	const encryptedMedia = Buffer.concat([cipher.update(Buffer.concat([media, Buffer.alloc(pad, pad)])), cipher.final()]);
	const files = createServer((_request, response) => {
		response.setHeader("Content-Disposition", 'attachment; filename="file.png"');
		response.end(encryptedMedia);
	}).listen(0, "127.0.0.1");
	const sockets = new Set<WebSocket>();
	const sent: Array<{ cmd: string; headers: { req_id: string }; body: Record<string, unknown> }> = [];
	const errors: Error[] = [];
	const received: string[] = [];
	const events: string[] = [];
	const downloads: Buffer[] = [];
	const alreadyLogged = new Set<string>();
	const connections: LiveConnection[] = [];
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("message", (raw) => {
			const frame = JSON.parse(String(raw)) as (typeof sent)[number];
			sent.push(frame);
			if (frame.cmd === "aibot_respond_msg" && frame.headers.req_id === "request-reject-stream") {
				socket.send(JSON.stringify({ headers: frame.headers, errcode: 40001, errmsg: "Stream rejected for test" }));
				return;
			}
			const body =
				frame.cmd === "aibot_upload_media_init"
					? { upload_id: "upload-1" }
					: frame.cmd === "aibot_upload_media_finish"
						? { media_id: "media-1", type: "file" }
						: undefined;
			socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: "ok", body }));
		});
	});
	try {
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const account: WecomAccountConfig = {
			service: "wecom",
			botId: "my-bot",
			welcomeText: "Welcome",
			collectFeedback: true,
			secret: "fake-secret",
			wsUrl: `ws://127.0.0.1:${address.port}`,
			channels: {},
		};
		const connect = async (id: string, dm: boolean) => {
			const path = join(root, id);
			const conversation: ResolvedConversation = {
				service: "wecom",
				botName: "bot",
				accountId: "test",
				account,
				channelKey: id,
				channel: { id, dm },
				conversationId: `test/${id}`,
				conversationName: id,
				access: { allowedUserIds: ["alice"] },
				gondolinSecrets: {},
				accountDir: root,
				sharedDir: join(root, "shared"),
				conversationDir: path,
				workspaceDir: path,
				gondolinDir: join(path, "gondolin"),
				accountMemoryPath: join(root, "shared", "memory.md"),
				channelMemoryPath: join(path, "memory.md"),
				logPath: join(path, "channel.jsonl"),
				filesDir: join(path, "incoming"),
				lockPath: join(path, ".lock"),
			};
			const connection = await connectWecomLive(conversation, {
				onCaughtUp: async () => {},
				onEvent: async (event) => {
					events.push(event.event);
				},
				hasMessage: (messageId) => alreadyLogged.has(messageId),
				onMessage: async (message) => {
					received.push(`${id}:${message.text}`);
					for (const attachment of message.attachments || []) downloads.push(await readFile(attachment.path));
				},
				onError: async (error) => {
					errors.push(error);
				},
			});
			connections.push(connection);
			return connection;
		};
		const [dm, group] = await Promise.all([connect("alice", true), connect("group", false)]);
		assert.equal(sent.filter((frame) => frame.cmd === "aibot_subscribe").length, 1);

		function deliver(socket: WebSocket, id: string, userId: string, chatId?: string) {
			socket.send(
				JSON.stringify({
					cmd: "aibot_msg_callback",
					headers: { req_id: `request-${id}` },
					body: {
						msgid: id,
						aibotid: account.botId,
						from: { userid: userId },
						chattype: chatId ? "group" : "single",
						chatid: chatId,
						msgtype: "text",
						text: { content: id },
					},
				}),
			);
		}
		async function waitFor(predicate: () => boolean): Promise<void> {
			for (let attempt = 0; attempt < 200; attempt++) {
				if (predicate()) return;
				await delay(20);
			}
			assert.fail("Timed out waiting for the WeCom test gateway");
		}

		const socket = sockets.values().next().value as WebSocket;
		alreadyLogged.add("old");
		deliver(socket, "old", "alice");
		deliver(socket, "task", "alice");
		deliver(socket, "task", "alice");
		deliver(socket, "ignored", "mallory", "group");
		deliver(socket, "group-task", "alice", "group");
		await waitFor(() => received.length >= 2);
		assert.deepEqual(received.sort(), ["alice:task", "group:group-task"]);
		const filesAddress = files.address();
		assert.ok(filesAddress && typeof filesAddress !== "string");
		socket.send(
			JSON.stringify({
				cmd: "aibot_msg_callback",
				headers: { req_id: "with-attachment" },
				body: {
					msgid: "with-attachment",
					aibotid: account.botId,
					from: { userid: "alice" },
					chattype: "single",
					msgtype: "mixed",
					mixed: {
						msg_item: [
							{ msgtype: "text", text: { content: "See this" } },
							{
								msgtype: "image",
								image: { url: `http://127.0.0.1:${filesAddress.port}/media`, aeskey: mediaKey.toString("base64") },
							},
						],
					},
					quote: { msgtype: "voice", voice: { content: "quoted transcription" } },
				},
			}),
		);
		await waitFor(() => downloads.length === 1);
		assert.deepEqual(downloads, [media]);
		assert.ok(received.some((text) => text.includes("quoted transcription")));

		dm.setReplyTo("task");
		await dm.syncPreview("Working");
		const inlineImage = join(root, "preview.png");
		await writeFile(inlineImage, media);
		await dm.send("Finished", [inlineImage], undefined, "task");
		const replies = sent.filter((frame) => frame.cmd === "aibot_respond_msg");
		assert.equal(replies.length, 2);
		assert.equal(replies[0].headers.req_id, "request-task");
		assert.equal(replies[1].headers.req_id, "request-task");
		assert.match(JSON.stringify(replies[0].body), /"finish":false/);
		assert.match(JSON.stringify(replies[0].body), /"feedback":/);
		assert.match(JSON.stringify(replies[1].body), /"finish":true/);
		assert.match(JSON.stringify(replies[1].body), /"msg_item":/);

		// The preview fills the stream limit, and finalization only pushes the overflow.
		const streamText = `${"界".repeat(6826)}ab`;
		const firstPush = `🙂${"x".repeat(4091)}`;
		const lastPush = "🙂tail";
		const longReply = streamText + firstPush + lastPush;
		deliver(socket, "long-task", "alice");
		await waitFor(() => received.includes("alice:long-task"));
		dm.setReplyTo("long-task");
		const beforeLongReply = sent.length;
		await dm.syncPreview(longReply);
		await dm.send(longReply);
		const [preview, final, ...overflow] = sent.slice(beforeLongReply);
		assert.equal(preview.cmd, "aibot_respond_msg");
		assert.equal(final.cmd, "aibot_respond_msg");
		const stream = preview.body.stream as { id: string; content: string; finish: boolean };
		assert.equal(Buffer.byteLength(stream.content), 20_480);
		assert.equal(stream.content, streamText);
		assert.equal(stream.finish, false);
		assert.deepEqual(final.body.stream, { id: stream.id, content: streamText, finish: true });
		assert.deepEqual(
			overflow.map(({ cmd, body }) => [cmd, body.markdown]),
			[
				["aibot_send_msg", { content: firstPush }],
				["aibot_send_msg", { content: lastPush }],
			],
		);

		// A rejected stream must fall back with the entire reply at the smaller push limit.
		deliver(socket, "reject-stream", "alice");
		await waitFor(() => received.includes("alice:reject-stream"));
		const beforeRejection = sent.length;
		await dm.send(longReply, [], undefined, "reject-stream");
		const [rejected, ...fallback] = sent.slice(beforeRejection);
		assert.equal(rejected.cmd, "aibot_respond_msg");
		const fallbackText = fallback.map(({ cmd, body }) => {
			assert.equal(cmd, "aibot_send_msg");
			const { content } = body.markdown as { content: string };
			assert.ok(Buffer.byteLength(content) <= 4096);
			return content;
		});
		assert.equal(fallbackText.join(""), longReply);
		assert.equal(errors.length, 1);
		assert.match(errors[0].message, /Stream rejected for test/);

		await group.sendImmediate("Later result");
		assert.equal(sent.at(-1)?.cmd, "aibot_send_msg");
		assert.equal(sent.at(-1)?.body.chatid, "group");

		function deliverEvent(id: string, eventtype: string, extra = {}) {
			socket.send(
				JSON.stringify({
					cmd: "aibot_event_callback",
					headers: { req_id: `event-${id}` },
					body: {
						msgid: id,
						aibotid: account.botId,
						from: { userid: "alice" },
						chattype: "single",
						msgtype: "event",
						event: { eventtype, ...extra },
					},
				}),
			);
		}
		deliverEvent("welcome", "enter_chat");
		deliverEvent("feedback", "feedback_event");
		deliverEvent("card-click", "template_card_event", { task_id: "card-1", event_key: "accept" });
		await waitFor(() => events.length === 2 && received.some((text) => text.includes("template card action")));
		assert.deepEqual(events, ["enter_chat", "feedback"]);
		assert.ok(sent.some((frame) => frame.cmd === "aibot_respond_welcome_msg"));
		const card = { card_type: "text_notice" as const, task_id: "replacement" };
		await dm.sendCard?.(card, { mode: "update", messageId: "card-click", userIds: ["alice"] });
		assert.equal(sent.at(-1)?.cmd, "aibot_respond_update_msg");
		assert.match(JSON.stringify(sent.at(-1)?.body), /"task_id":"card-1"/);
		await group.sendCard?.(card);
		assert.equal(sent.at(-1)?.body.msgtype, "template_card");
		const file = join(root, "result.txt");
		await writeFile(file, "test result");
		await group.sendMedia?.(file);
		assert.deepEqual(
			sent.slice(-4).map((frame) => frame.cmd),
			["aibot_upload_media_init", "aibot_upload_media_chunk", "aibot_upload_media_finish", "aibot_send_msg"],
		);
		assert.equal(sent.at(-1)?.body.msgtype, "file");

		socket.terminate();
		await waitFor(() => sent.filter((frame) => frame.cmd === "aibot_subscribe").length === 2);
		deliver(sockets.values().next().value as WebSocket, "after-reconnect", "alice");
		await waitFor(() => received.includes("alice:after-reconnect"));
	} finally {
		await Promise.all(connections.map((connection) => connection.disconnect()));
		for (const socket of sockets) socket.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => files.close(() => resolve()));
		await delay(1100);
		await rm(root, { recursive: true, force: true });
	}
});
