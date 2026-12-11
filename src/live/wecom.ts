import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { BaseMessage, EventMessage, TemplateCard, WsFrameHeaders } from "@wecom/aibot-node-sdk";
import type { ResolvedConversation } from "../core/config-types.js";
import type { AttachmentInput } from "../core/runtime-types.js";
import { formatMarkdownForService } from "../render/format.js";
import { guessAttachmentKind, guessMimeType, storeDownloadedAttachment } from "./common.js";
import type { LiveConnection, LiveConnectionHandlers } from "./types.js";
import { openWecomBroker, type WecomFrame, WecomRejection } from "./wecom-broker.js";
import { createWecomClient } from "./wecom-client.js";

type Media = { kind: "image" | "file" | "video"; url: string; aeskey?: string };
const REPLY_WINDOW_MS = 5 * 60_000;
const STREAM_CONTENT_BYTES = 20_480; // Documented WeCom replyStream content limit.
const PUSH_MARKDOWN_BYTES = 4096;

function* markdownChunks(text: string, maxBytes: number): Generator<string, void> {
	let start = 0;
	let offset = 0;
	let bytes = 0;
	for (const character of text) {
		const length = Buffer.byteLength(character);
		if (bytes + length > maxBytes) {
			yield text.slice(start, offset);
			start = offset;
			bytes = 0;
		}
		offset += character.length;
		bytes += length;
	}
	if (offset > start) yield text.slice(start, offset);
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readContent(content: Pick<BaseMessage, "msgtype"> & object, text: string[], media: Media[]): void {
	const data = record(record(content)[content.msgtype]);
	switch (content.msgtype) {
		case "text":
		case "voice":
			if (typeof data.content === "string") text.push(data.content);
			break;
		case "mixed":
			if (Array.isArray(data.msg_item)) {
				for (const item of data.msg_item) {
					const parsed = record(item);
					if (parsed.msgtype === "text" || parsed.msgtype === "image") {
						readContent({ msgtype: parsed.msgtype, ...parsed } as BaseMessage, text, media);
					}
				}
			}
			break;
		case "image":
		case "file":
		case "video":
			if (typeof data.url === "string") {
				media.push({
					kind: content.msgtype,
					url: data.url,
					aeskey: typeof data.aeskey === "string" ? data.aeskey : undefined,
				});
			}
			break;
	}
}

function ackId(frame: { body?: unknown }): string | undefined {
	const id = record(frame.body).msgid;
	return typeof id === "string" ? id : undefined;
}

function mediaType(path: string) {
	if (/\.amr$/i.test(path)) return "voice";
	const kind = guessAttachmentKind(path, guessMimeType(path));
	return kind === "audio" ? "file" : kind;
}

export async function connectWecomLive(
	conversation: ResolvedConversation,
	handlers: LiveConnectionHandlers,
): Promise<LiveConnection> {
	if (conversation.account.service !== "wecom") throw new Error("Expected a WeCom account");
	const account = conversation.account;
	const chatId = conversation.channel.id;
	const downloader = createWecomClient(account, false);
	const frames = new Map<string, { frame: WsFrameHeaders; received: number; cardTaskId?: string }>();
	const seen = new Set<string>();
	let received = Promise.resolve();
	let closed = false;
	let replyTo: string | undefined;
	let preview: { messageId: string; id: string; text: string; done: boolean } | undefined;

	function noteError(error: unknown) {
		return handlers.onError(error instanceof Error ? error : new Error(String(error))).catch(() => undefined);
	}

	function matchesConversation(body: BaseMessage | EventMessage) {
		const dm = body.chattype ? body.chattype === "single" : !body.chatid;
		const target = dm ? body.from?.userid : body.chatid;
		return body.aibotid === account.botId && target === chatId && dm === Boolean(conversation.channel.dm);
	}

	async function receive({ headers, body }: WecomFrame) {
		if (closed || !body?.msgid || !body.from?.userid || !matchesConversation(body)) return;
		const allowed = conversation.access.allowedUserIds;
		if (allowed?.length && !allowed.includes(body.from.userid)) return;
		if (seen.has(body.msgid) || handlers.hasMessage?.(body.msgid)) return;
		const receivedAt = Date.now();
		const event = body.msgtype === "event" ? record(body.event) : undefined;
		frames.set(body.msgid, {
			frame: { headers },
			received: receivedAt,
			cardTaskId: typeof event?.task_id === "string" ? event.task_id : undefined,
		});
		if (frames.size > 512) frames.delete(frames.keys().next().value as string);
		const text: string[] = [];
		const media: Media[] = [];
		if (event) {
			switch (event.eventtype) {
				case "enter_chat":
					if (account.welcomeCard || account.welcomeText) {
						await broker.request({
							type: "welcome",
							frame: { headers },
							body: account.welcomeCard
								? { msgtype: "template_card", template_card: account.welcomeCard }
								: { msgtype: "text", text: { content: account.welcomeText || "" } },
						});
					}
					await handlers.onEvent?.({
						messageId: body.msgid,
						event: "enter_chat",
						userId: body.from.userid,
						data: event,
					});
					break;
				case "template_card_event":
					if (typeof event.event_key === "string" && typeof event.task_id === "string") {
						const card = Object.hasOwn(account.cardUpdates || {}, event.event_key)
							? account.cardUpdates?.[event.event_key]
							: undefined;
						if (card) {
							await broker
								.request({
									type: "card",
									frame: { headers },
									card: { ...card, task_id: event.task_id },
									update: true,
								})
								.catch(noteError);
						}
					}
					text.push(`[WeCom template card action: ${JSON.stringify(event)}]`);
					break;
				case "feedback_event":
					await handlers.onEvent?.({ messageId: body.msgid, event: "feedback", userId: body.from.userid, data: event });
					break;
			}
			if (!text.length) {
				markSeen(body.msgid);
				return;
			}
		} else {
			readContent(body as BaseMessage, text, media);
			if (!conversation.channel.dm && account.botDisplayName && text.length > 0) {
				const mention = `@${account.botDisplayName}`;
				const first = text[0].trimStart();
				if (first === mention || (first.startsWith(mention) && /^\s/u.test(first.slice(mention.length)))) {
					text[0] = first.slice(mention.length).trimStart();
				}
			}
			const quote = (body as BaseMessage).quote;
			if (quote) {
				const quoted: string[] = [];
				readContent(quote, quoted, media);
				if (quoted.length) text.push(`[Quoted WeCom message]\n${quoted.join("\n")}`);
			}
		}
		const attachments: AttachmentInput[] = [];
		for (const [index, item] of media.entries()) {
			try {
				const { buffer, filename } = await downloader.downloadFile(item.url, item.aeskey);
				const name =
					filename || `${item.kind}-${index}${item.kind === "image" ? ".jpg" : item.kind === "video" ? ".mp4" : ""}`;
				const attachment = await storeDownloadedAttachment(
					conversation,
					body.msgid.replace(/[^a-zA-Z0-9._-]/g, "_"),
					index,
					name,
					buffer,
					guessMimeType(name),
				);
				attachments.push({ ...attachment, kind: item.kind });
			} catch {
				text.push(`[WeCom ${item.kind} could not be downloaded]`);
				await noteError(new Error(`WeCom ${item.kind} download failed`));
			}
		}
		await handlers.onMessage(
			{
				messageId: body.msgid,
				userId: body.from.userid,
				text: text.join("\n"),
				mentionedBot: true,
				attachments,
			},
			{ messageId: body.msgid },
		);
		markSeen(body.msgid);
	}

	function markSeen(messageId: string) {
		seen.add(messageId);
		if (seen.size > 2048) seen.delete(seen.values().next().value as string);
	}

	await handlers.onCaughtUp();
	let broker!: Awaited<ReturnType<typeof openWecomBroker>>;
	const earlyFrames: WecomFrame[] = [];
	function enqueue(frame: WecomFrame) {
		received = received.then(() => receive(frame)).catch(noteError);
	}
	broker = await openWecomBroker(
		conversation.accountDir,
		account,
		(frame) => {
			if (broker) enqueue(frame);
			else earlyFrames.push(frame);
		},
		(error) => void noteError(error),
		() => void handlers.onDisconnect?.().catch(noteError),
	);
	for (const frame of earlyFrames) enqueue(frame);

	async function sendText(text: string, messageId?: string, signal?: AbortSignal, imagePaths: string[] = []) {
		let id: string | undefined;
		let deliveredImages = false;
		const markdown = formatMarkdownForService("wecom", text).text;
		let remaining = markdown;
		const original = messageId && frames.get(messageId);
		if (markdown && original && !preview?.done && Date.now() - original.received < REPLY_WINDOW_MS) {
			signal?.throwIfAborted();
			const content = markdownChunks(markdown, STREAM_CONTENT_BYTES).next().value ?? "";
			const streamId = preview?.messageId === messageId ? preview.id : randomUUID();
			try {
				const response = await broker.request({
					type: "stream",
					frame: original.frame,
					streamId,
					imagePaths,
					content,
					done: true,
					feedback: account.collectFeedback && !preview?.text ? { id: streamId } : undefined,
				});
				id = ackId(response);
				deliveredImages = imagePaths.length > 0;
				remaining = markdown.slice(content.length);
				if (preview?.messageId === messageId) preview = undefined;
			} catch (error) {
				if (!(error instanceof WecomRejection)) throw error;
				await noteError(error);
			}
		}
		for (const content of markdownChunks(remaining, PUSH_MARKDOWN_BYTES)) {
			signal?.throwIfAborted();
			id = ackId(await broker.request({ type: "push", chatId, body: { msgtype: "markdown", markdown: { content } } }));
		}
		return { id, deliveredImages };
	}

	async function syncPreview(markdown: string, done = false): Promise<string[]> {
		if (!replyTo) return [];
		const original = frames.get(replyTo);
		if (!original || Date.now() - original.received >= REPLY_WINDOW_MS) return [];
		const content = markdownChunks(formatMarkdownForService("wecom", markdown).text, STREAM_CONTENT_BYTES).next().value;
		if (!content) return [];
		if (preview?.messageId !== replyTo) preview = { messageId: replyTo, id: randomUUID(), text: "", done: false };
		const current = preview;
		if (current.done || (current.text === content && !done)) return [];
		try {
			await broker.request({
				type: "stream",
				frame: original.frame,
				streamId: current.id,
				content,
				done,
				feedback: account.collectFeedback && !current.text ? { id: current.id } : undefined,
			});
			current.text = content;
			current.done = done;
		} catch (error) {
			await noteError(error);
		}
		return [];
	}

	return {
		conversation,
		async disconnect() {
			closed = true;
			broker.close();
		},
		async sendImmediate(text, messageId) {
			return (await sendText(text, messageId)).id;
		},
		async send(text, paths = [], signal, messageId = replyTo) {
			const inlineImages: string[] = [];
			let inlineBytes = 0;
			for (const path of paths) {
				if (!/\.(jpe?g|png)$/i.test(path) || inlineImages.length === 10) continue;
				const size = (await stat(path)).size;
				if (inlineBytes + size > 10 * 1024 * 1024) continue;
				inlineImages.push(path);
				inlineBytes += size;
			}
			const result = await sendText(text, messageId, signal, inlineImages);
			let id = result.id;
			for (const path of paths) {
				if (result.deliveredImages && inlineImages.includes(path)) continue;
				signal?.throwIfAborted();
				const response = await broker.request({ type: "media", chatId, path, mediaType: mediaType(path) });
				id = ackId(response) ?? id;
			}
			return id;
		},
		async startTyping() {
			if (!preview) await syncPreview("Processing…");
		},
		async stopTyping() {},
		syncPreview,
		async clearPreview() {
			if (preview && !preview.done) await syncPreview("Stopped.", true);
			preview = undefined;
		},
		setReplyTo(messageId) {
			replyTo = messageId;
			preview = undefined;
		},
		async sendMedia(path, mode = "push", messageId = replyTo, type = mediaType(path)) {
			const callback = messageId ? frames.get(messageId) : undefined;
			if (mode === "reply" && (!callback || Date.now() - callback.received >= REPLY_WINDOW_MS)) {
				throw new Error("A media reply requires a recent WeCom message callback");
			}
			return ackId(
				await broker.request({
					type: "media",
					chatId,
					path,
					mediaType: type,
					frame: mode === "reply" ? callback?.frame : undefined,
				}),
			);
		},
		async sendCard(card: TemplateCard, options = {}) {
			const { mode = "push", messageId = replyTo, content, feedbackId, userIds } = options;
			if (mode === "push") {
				return ackId(
					await broker.request({ type: "push", chatId, body: { msgtype: "template_card", template_card: card } }),
				);
			}
			const callback = messageId && frames.get(messageId);
			if (!callback || Date.now() - callback.received >= REPLY_WINDOW_MS) {
				throw new Error("No recent WeCom callback for this card");
			}
			if (content && mode !== "reply") throw new Error("Card content requires reply mode");
			if (mode === "update" && (!callback.cardTaskId || Date.now() - callback.received >= 5000)) {
				throw new Error("Card updates require a recent template card callback");
			}
			return ackId(
				await broker.request({
					type: "card",
					frame: callback.frame,
					card: mode === "update" ? { ...card, task_id: callback.cardTaskId } : card,
					update: mode === "update",
					userIds,
					feedback: feedbackId ? { id: feedbackId } : undefined,
					stream: content ? { id: preview?.id ?? randomUUID(), content } : undefined,
				}),
			);
		},
	};
}
