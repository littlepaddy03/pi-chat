import type { TemplateCard, WeComMediaType } from "@wecom/aibot-node-sdk";
import type { ResolvedConversation } from "../core/config-types.js";
import type { InboundMessageInput } from "../core/runtime-types.js";

export interface LiveConnectionHandlers {
	onMessage(input: InboundMessageInput, checkpoint?: { cursor?: string; messageId?: string }): Promise<void>;
	onCaughtUp(): Promise<void>;
	onError(error: Error): Promise<void>;
	hasMessage?(messageId: string): boolean;
	onEvent?(event: { messageId: string; event: string; userId: string; data: Record<string, unknown> }): Promise<void>;
	onDisconnect?(): Promise<void>;
}

export interface ResumeState {
	cursor?: string;
	messageId?: string;
}

export interface LiveConnection {
	conversation: ResolvedConversation;
	disconnect(): Promise<void>;
	sendImmediate(text: string, replyToMessageId?: string): Promise<string | undefined>;
	send(
		text: string,
		attachmentPaths?: string[],
		signal?: AbortSignal,
		replyToMessageId?: string,
	): Promise<string | undefined>;
	startTyping(status?: string): Promise<void>;
	stopTyping(): Promise<void>;
	syncPreview(markdown: string, done?: boolean): Promise<string[]>;
	clearPreview(): Promise<void>;
	setReplyTo(messageId: string | undefined): void;
	sendCard?(
		card: TemplateCard,
		options?: {
			mode?: "push" | "reply" | "update";
			messageId?: string;
			content?: string;
			feedbackId?: string;
			userIds?: string[];
		},
	): Promise<string | undefined>;
	sendMedia?(
		path: string,
		mode?: "push" | "reply",
		messageId?: string,
		type?: WeComMediaType,
	): Promise<string | undefined>;
}
