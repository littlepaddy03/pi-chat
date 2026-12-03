import { WSClient } from "@wecom/aibot-node-sdk";
import type { WecomAccountConfig } from "../core/config-types.js";

export function createWecomClient(account: WecomAccountConfig, reconnect = true): WSClient {
	return new WSClient({
		botId: account.botId,
		secret: account.secret,
		wsUrl: account.wsUrl,
		maxReconnectAttempts: reconnect ? -1 : 0,
		maxAuthFailureAttempts: 0,
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	});
}

export function connectWecomClient(client: WSClient): Promise<void> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			cleanup();
			reject(new Error("Timed out authenticating the WeCom bot"));
		}, 15000);
		function cleanup() {
			clearTimeout(timeout);
			client.off("authenticated", authenticated);
			client.off("error", failed);
		}
		function authenticated() {
			cleanup();
			resolve();
		}
		function failed(error: Error) {
			cleanup();
			reject(error);
		}
		client.once("authenticated", authenticated);
		client.once("error", failed);
		try {
			client.connect();
		} catch (error) {
			cleanup();
			reject(error);
		}
	});
}
