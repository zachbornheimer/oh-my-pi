import { describe, expect, it } from "bun:test";
import {
	BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
	BUILTIN_SLASH_COMMANDS,
	lookupBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";

describe("/omp slash command", () => {
	it("resolves /omp to the session command", async () => {
		expect(lookupBuiltinSlashCommand("omp")?.name).toBe("session");
		expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has("omp")).toBe(true);
	});

	it("suggests /omp as the session command in autocomplete", async () => {
		const provider = new CombinedAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], process.cwd());

		const suggestions = await provider.getSuggestions(["/omp"], 0, 4);

		expect(suggestions?.items[0]).toMatchObject({
			value: "omp",
			description: "Session management commands",
		});
	});
});
