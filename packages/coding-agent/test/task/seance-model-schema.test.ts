import { describe, expect, it } from "bun:test";
import { AuthStorage } from "../../src/session/auth-storage";
import { ModelRegistry } from "../../src/config/model-registry";
import { getBundledAgent } from "../../src/task/agents";
import { getTaskSchema } from "../../src/task/types";
import { validateSeanceParams, restoreSeanceSession, seanceTaskSchemaFields } from "../../src/task/seance";

describe("seance model and schema contract", () => {
	it("advertises source and model only for bundled consult task schema", () => {
		const basic = getTaskSchema({ isolationEnabled: false, batchEnabled: false }).toJsonSchema();
		const consult = getTaskSchema({
			isolationEnabled: false,
			batchEnabled: false,
			seanceFields: seanceTaskSchemaFields,
		}).toJsonSchema();
		expect(JSON.stringify(basic)).not.toContain("sourceSession");
		expect(JSON.stringify(consult)).toContain("sourceSession");
		expect(JSON.stringify(consult)).toContain("model");
	});
	it("refuses foreign agent source selectors and requires bundled seance source", () => {
		expect(
			validateSeanceParams({
				params: { agent: "other", sourceSession: "id" },
				batchEnabled: false,
				defaultAgent: "task",
				seanceAdvertised: true,
			}),
		).toContain("only accepted");
		expect(
			validateSeanceParams({
				params: { agent: "seance" },
				batchEnabled: false,
				defaultAgent: "task",
				seanceAdvertised: true,
			}),
		).toContain("requires");
		expect(
			validateSeanceParams({
				params: { agent: "seance", sourceSession: "id" },
				batchEnabled: false,
				defaultAgent: "task",
				seanceAdvertised: true,
			}),
		).toBeUndefined();
	});
	it("restores exact authenticated model with restricted read-only tools", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("anthropic", "test-key");
			const registry = new ModelRegistry(auth);
			const init = {
				systemPrompt: ["restricted consult"],
				task: "answer",
				tools: ["read", "find", "write", "yield"],
				agent: "seance",
				resolvedModel: "anthropic/claude-sonnet-4-5",
				restrictToolNames: true,
				spawns: "",
			};
			expect(getBundledAgent("seance")?.source).toBe("bundled");
			expect(await restoreSeanceSession({ init, cwd: "/consult", modelRegistry: registry })).toEqual({
				cwd: "/consult",
				modelPattern: "anthropic/claude-sonnet-4-5",
				toolNames: ["read", "find", "yield"],
			});
			expect(
				await restoreSeanceSession({
					init: { ...init, tools: ["find"] },
					cwd: "/consult",
					modelRegistry: registry,
				}),
			).toBeUndefined();
			expect(
				await restoreSeanceSession({
					init: { ...init, restrictToolNames: false },
					cwd: "/consult",
					modelRegistry: registry,
				}),
			).toBeUndefined();
		} finally {
			auth.close();
		}
	});
});
