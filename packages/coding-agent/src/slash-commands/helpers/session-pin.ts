import { errorMessage } from "@oh-my-pi/pi-utils";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthAccountSummary } from "../../session/auth-storage";
import type { AgentSession } from "../../session/agent-session";
import type { SessionOAuthAccountList } from "../../session/agent-session-types";

import type { SessionPinAccount } from "../../modes/view-model/overlays/session-account-selector";
import { formatActiveAccountLabel } from "./active-oauth-account";

/** Add stable user-facing labels to provider account summaries. */
export function toSessionPinAccounts(accounts: readonly OAuthAccountSummary[]): SessionPinAccount[] {
	return accounts.map(account => {
		const enterpriseUrl = account.enterpriseUrl?.trim();
		return {
			...account,
			label: (formatActiveAccountLabel(account) ?? enterpriseUrl) || `OAuth credential #${account.credentialId}`,
		};
	});
}

/** Match a `/session pin` selector by 1-based position or exact account identity. */
export function matchSessionPinAccounts(accounts: readonly SessionPinAccount[], selector: string): SessionPinAccount[] {
	const wanted = selector.trim().toLowerCase();
	if (!wanted) return [];
	if (wanted === "active") return accounts.filter(account => account.active);

	if (/^\d+$/.test(wanted)) {
		const position = Number(wanted) - 1;
		const positioned = accounts.find(account => account.position === position);
		if (positioned) return [positioned];
	}

	return accounts.filter(account =>
		[
			account.label,
			account.email,
			account.accountId,
			account.projectId,
			account.enterpriseUrl,
			account.orgId,
			account.orgName,
			`OAuth credential #${account.credentialId}`,
		].some(value => value?.trim().toLowerCase() === wanted),
	);
}

/** `/session pin [account]`: list the current provider's stored OAuth accounts, or pin the one `arg` names. */
export async function sessionPinReply(arg: string, session: AgentSession): Promise<string> {
	if (session.isStreaming) return "Cannot pin an account while the session is streaming.";
	let accountList: SessionOAuthAccountList | undefined;
	try {
		accountList = await session.listCurrentProviderOAuthAccounts();
	} catch (error) {
		return `Could not load provider accounts: ${errorMessage(error)}`;
	}
	if (!accountList) return "Select a model before pinning a provider account.";
	const { provider } = accountList;
	const providerName = getOAuthProviders().find(candidate => candidate.id === provider)?.name ?? provider;
	const accounts = toSessionPinAccounts(accountList.accounts);
	if (accounts.length === 0) {
		const source = session.modelRegistry.authStorage.keys.describe(provider, session.sessionId);
		return source
			? `No stored OAuth accounts for ${providerName}. Current auth comes from ${source}.`
			: `No stored OAuth accounts for ${providerName}. Use /login to add one.`;
	}
	const selector = arg.trim();
	if (!selector) {
		return [
			`OAuth accounts for ${providerName}:`,
			...accounts.map(account => `${account.position + 1}. ${account.label}${account.active ? " (active)" : ""}`),
			"",
			"Pin one with `/session pin <number|email|account id>`.",
		].join("\n");
	}
	const matches = matchSessionPinAccounts(accounts, selector);
	if (matches.length === 0) return `No ${providerName} account matches "${selector}".`;
	if (matches.length > 1) {
		const listed = matches.map(account => `${account.position + 1}. ${account.label}`).join(", ");
		return `"${selector}" matches multiple ${providerName} accounts: ${listed}. Use the account number.`;
	}
	const account = matches[0];
	if (!account || !session.pinCurrentProviderOAuthAccount(account.credentialId)) {
		return `${account?.label ?? selector} is no longer available to pin.`;
	}
	return `Pinned ${account.label} to this session for ${providerName}.`;
}
