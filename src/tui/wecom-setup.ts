import { randomBytes } from "node:crypto";
import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import { getAccountStorageDir, saveChatConfig } from "../config.js";
import type { ChatConfig, WecomAccountConfig } from "../core/config-types.js";
import { makeAccountKey, makeChannelKey } from "../core/keys.js";
import { openWecomBroker } from "../live/wecom-broker.js";
import { connectWecomClient, createWecomClient } from "../live/wecom-client.js";
import { runWithLoader, showNotice } from "./dialogs.js";

export async function createWecomAccount(ctx: ExtensionContext, config: ChatConfig): Promise<string | undefined> {
	const botId = (await ctx.ui.input("WeCom Bot ID"))?.trim();
	if (!botId) return;
	const secret = (await ctx.ui.input("WeCom long-connection Secret"))?.trim();
	if (!secret) return;
	const label = await ctx.ui.input("Bot display name in WeCom", "WeCom");
	if (label === undefined) return;
	if (Object.values(config.accounts).some((account) => account.service === "wecom" && account.botId === botId)) {
		await showNotice(
			ctx,
			"WeCom account already exists",
			"Add another conversation under the existing account.",
			"warning",
		);
		return;
	}
	const botDisplayName = label.trim() || undefined;
	const account: WecomAccountConfig = {
		service: "wecom",
		botId,
		secret,
		botDisplayName,
		name: botDisplayName || "WeCom",
		channels: {},
	};
	const result = await runWithLoader(ctx, "Authenticating the WeCom bot...", async () => {
		const client = createWecomClient(account, false);
		try {
			await connectWecomClient(client);
		} finally {
			client.disconnect();
		}
	});
	if (result.error) {
		await showNotice(ctx, "WeCom setup error", result.error, "error");
		return;
	}
	const base = makeAccountKey("wecom", account.name || botId);
	let key = base;
	for (let suffix = 2; Object.hasOwn(config.accounts, key); suffix++) key = `${base}-${suffix}`;
	config.accounts[key] = account;
	await saveChatConfig(config);
	return key;
}

export async function addWecomChannel(
	ctx: ExtensionContext,
	config: ChatConfig,
	accountId: string,
	account: WecomAccountConfig,
	dm: boolean,
): Promise<void> {
	const code = `pi-pair-${randomBytes(6).toString("hex")}`;
	const instruction = dm ? "Send this code in a DM to the bot" : "Mention the bot in the group and send this code";
	if (!(await ctx.ui.confirm("Pair WeCom conversation", `${instruction}: ${code}\nSend it after choosing Yes.`)))
		return;
	const result = await runWithLoader(ctx, `Waiting for ${code} (60 seconds)...`, async () => {
		let resolveTarget!: (target: { id: string; userId: string } | undefined) => void;
		const target = new Promise<{ id: string; userId: string } | undefined>((resolve) => {
			resolveTarget = resolve;
		});
		const broker = await openWecomBroker(
			getAccountStorageDir(accountId),
			account,
			({ body }) => {
				if (!body || body.msgtype !== "text" || body.chattype !== (dm ? "single" : "group")) return;
				if (!("text" in body) || typeof body.text?.content !== "string" || !body.text.content.includes(code)) return;
				const userId = body.from.userid;
				const id = dm ? userId : body.chatid;
				if (id && userId) resolveTarget({ id, userId });
			},
			() => {},
			() => resolveTarget(undefined),
		);
		const timeout = setTimeout(() => resolveTarget(undefined), 60000);
		try {
			return await target;
		} finally {
			clearTimeout(timeout);
			broker.close();
		}
	});
	if (!result.value) {
		await showNotice(ctx, "WeCom pairing failed", result.error || "No matching message arrived.", "warning");
		return;
	}
	const { id, userId } = result.value;
	if (Object.values(account.channels).some((channel) => channel.id === id && Boolean(channel.dm) === dm)) {
		await showNotice(ctx, "Already paired", id);
		return;
	}
	const name = (await ctx.ui.input("Conversation label", id))?.trim();
	if (!name) return;
	const base = makeChannelKey(name, dm ? "dm" : "group");
	let key = base;
	for (let suffix = 2; Object.hasOwn(account.channels, key); suffix++) key = `${base}-${suffix}`;
	account.channels[key] = { id, name, dm, access: { allowedUserIds: [userId] } };
	await saveChatConfig(config);
}
