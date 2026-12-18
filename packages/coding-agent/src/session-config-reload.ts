import type { Settings, SettingsReloadResult } from "./config/settings";

/** Session-facing report of an already validated Settings transaction. Never renders setting values except model roles. */
export function configReloadNotice(
	settings: Pick<Settings, "getModelRoles">,
	result: SettingsReloadResult,
	previousRoles?: Readonly<Record<string, string | undefined>>,
): { level: "info" | "warning" | "error"; message: string } | undefined {
	if (result.status === "rejected") {
		const location = `${result.error.file}${result.error.line === undefined ? "" : `:${result.error.line}`}`;
		return { level: "error", message: `${location}: ${result.error.message}; previous config retained.` };
	}
	if (result.status === "deferred") return undefined;
	const parts: string[] = [];
	if (result.changedPaths.length > 0) {
		const roles = Object.entries(settings.getModelRoles())
			.filter(
				([role, selector]) =>
					previousRoles?.[role] !== selector &&
					result.changedPaths.some(key => key === "modelRoles" || key === `modelRoles.${role}`),
			)
			.map(([role, selector]) => `@${role} → ${selector}`);
		parts.push(roles.length > 0 ? `Config reloaded: ${roles.join("; ")}` : "Config reloaded");
	} else if (result.recovered) {
		parts.push("Config valid again");
	}
	if (result.restartRequiredPaths.length > 0) {
		parts.push(`Restart required: ${result.restartRequiredPaths.join(", ")}`);
	}
	if (parts.length === 0) return undefined;
	return {
		level: result.restartRequiredPaths.length > 0 ? "warning" : "info",
		message: `${parts.join(". ")}.`,
	};
}
