import type {
	ChatAccountConfig,
	ChatService,
	DiscordAccountConfig,
	TelegramAccountConfig,
} from "../core/config-types.js";
import type { DiscoverySnapshot } from "../core/discovery-types.js";
import { removeDiscoverySnapshot, saveDiscoverySnapshot } from "../discovery-store.js";
import { discordDiscoveryProvider } from "./discord.js";
import { telegramDiscoveryProvider } from "./telegram.js";
import type { AccountDraft, DiscoveryProvider } from "./types.js";

const providers: Record<Exclude<ChatService, "wecom">, DiscoveryProvider> = {
	telegram: telegramDiscoveryProvider,
	discord: discordDiscoveryProvider,
};

export async function validateAccountDraft(draft: AccountDraft) {
	return providers[draft.service].validate(draft);
}

export async function refreshAccountSnapshot(
	accountId: string,
	account: ChatAccountConfig,
): Promise<DiscoverySnapshot> {
	await removeDiscoverySnapshot(accountId);
	const snapshot: DiscoverySnapshot =
		account.service === "wecom"
			? {
					accountId,
					service: "wecom",
					fetchedAt: new Date().toISOString(),
					identity: { id: account.botId, name: account.name || account.botId },
					channels: Object.values(account.channels).map((channel) => ({
						id: channel.id,
						name: channel.name || channel.id,
						dm: channel.dm,
					})),
					users: [],
					roles: [],
				}
			: await providers[account.service].fetchSnapshot(accountId, account);
	await saveDiscoverySnapshot(snapshot);
	return snapshot;
}

export function updateAccountIdentityFromSnapshot(
	account: ChatAccountConfig,
	snapshot: DiscoverySnapshot,
): ChatAccountConfig {
	if (account.service === "wecom") return account;
	if (account.service === "telegram") {
		const next: TelegramAccountConfig = {
			...account,
			botUserId: snapshot.identity.id,
			botUsername: snapshot.identity.userName,
		};
		if (!next.name) next.name = snapshot.identity.name;
		return next;
	}
	const next: DiscordAccountConfig = {
		...account,
		botUserId: snapshot.identity.id,
		botUsername: snapshot.identity.userName,
		serverId: account.serverId,
		serverName: snapshot.identity.workspaceName || account.serverName,
	};
	if (!next.name) next.name = snapshot.identity.name;
	return next;
}
