import { describe, expect, it } from "bun:test";
import { parseArgs } from "./args";
import {
	BOOLEAN_FLAGS,
	EXTENSION_SHADOWABLE_STRING_FLAGS,
	flagConsumesValue,
	isSessionPathArg,
	isUnknownLongValueCandidate,
	OPTIONAL_FLAGS,
	OPTIONAL_VALUE_FLAGS,
	optionalFlagTakes,
	PROFILE_BOOTSTRAP_BOUNDARY_ARG,
	restartArgv,
	STRING_VALUE_FLAGS,
	VALUELESS_FLAGS,
} from "./flag-tables";

describe("--inject flag classification", () => {
	it("is a value-less launch flag that leaves the following prompt positional", () => {
		expect(BOOLEAN_FLAGS["--inject"]).toBe("inject");
		expect(VALUELESS_FLAGS.has("--inject")).toBe(true);
		expect(STRING_VALUE_FLAGS.has("--inject")).toBe(false);
		expect(OPTIONAL_VALUE_FLAGS.has("--inject")).toBe(false);
		expect(isUnknownLongValueCandidate("--inject")).toBe(false);
		expect(flagConsumesValue("--inject", "hello")).toBe(false);

		expect(parseArgs(["--inject", "--resume", "abc", "hello"])).toMatchObject({
			inject: true,
			resume: "abc",
			messages: ["hello"],
			unrecognizedFlags: [],
		});
	});

	it("is dropped by a relaunch (one-shot), along with its resume selector and positional prompt", () => {
		expect(restartArgv(["--inject", "--resume", "abc", "hello"])).toEqual([]);
		expect(restartArgv(["--model", "opus", "--inject", "--resume", "abc", "hello"])).toEqual(["--model", "opus"]);
	});
});

describe("flagConsumesValue", () => {
	it("consumes for known value flags, even a flag-like successor", () => {
		expect(flagConsumesValue("--model", "opus")).toBe(true);
		expect(flagConsumesValue("--system-prompt", "--profile")).toBe(true);
		expect(flagConsumesValue("--system-prompt=inline", "--profile")).toBe(false);
	});

	it("treats optional-value flags as consuming only a non-flag successor", () => {
		expect(flagConsumesValue("--resume", "abc")).toBe(true);
		expect(flagConsumesValue("--resume", "--print")).toBe(false);
		expect(flagConsumesValue("--resume", undefined)).toBe(false);
		expect(flagConsumesValue("-r", "abc")).toBe(true);
	});

	it("keeps shadowable string flags conservative for flag-like successors", () => {
		expect(EXTENSION_SHADOWABLE_STRING_FLAGS.has("--plan")).toBe(true);
		expect(flagConsumesValue("--plan", "opus")).toBe(true);
		expect(flagConsumesValue("--plan", "--profile")).toBe(false);
		expect(flagConsumesValue("--plan", "--profile=work")).toBe(false);
	});

	it("consumes for unknown long options only when the successor is value-like", () => {
		expect(isUnknownLongValueCandidate("--extension-flag")).toBe(true);
		expect(flagConsumesValue("--extension-flag", "value")).toBe(true);
		expect(flagConsumesValue("--extension-flag", "--print")).toBe(false);
		expect(flagConsumesValue("--extension-flag=value", "next")).toBe(false);
	});

	it("never consumes for a value-less flag or a missing successor", () => {
		expect(flagConsumesValue("--print", "hello")).toBe(false);
		expect(flagConsumesValue("--model", undefined)).toBe(false);
		expect(PROFILE_BOOTSTRAP_BOUNDARY_ARG).toBe("--omp-profile-boundary");
	});
});

describe("optionalFlagTakes", () => {
	it("accepts a non-empty value token but not a flag or an empty value when rejectEmpty", () => {
		expect(optionalFlagTakes(OPTIONAL_FLAGS["--resume"], "sid")).toBe(true);
		expect(optionalFlagTakes(OPTIONAL_FLAGS["--resume"], "")).toBe(false);
		expect(optionalFlagTakes(OPTIONAL_FLAGS["--resume"], "-x")).toBe(false);
		expect(optionalFlagTakes(OPTIONAL_FLAGS["--resume"], undefined)).toBe(false);
	});
});

describe("isSessionPathArg", () => {
	it.each([
		["/tmp/sessions/a.jsonl", true],
		["relative/dir/session", true],
		["windows\\path\\a.jsonl", true],
		["019e84ed-b4cc-7000-9c87-5afe6df992c1", false],
		["abcdef", false],
		["notes.json", false],
	])("classifies %j as path=%s", (arg, expected) => {
		expect(isSessionPathArg(arg)).toBe(expected);
	});
});

describe("restartArgv", () => {
	it("keeps configuration flags, drops optional/session selectors and positionals, and stops at --", () => {
		expect(
			restartArgv([
				"--model",
				"opus",
				"--session-dir",
				"/s",
				"--continue",
				"--resume",
				"abc",
				"--inject",
				"hello",
				"--print",
				"--",
				"--model",
				"sonnet",
				"tail",
			]),
		).toEqual(["--model", "opus", "--session-dir", "/s", "--print"]);
	});

	it("drops caller-selected flags and records their last values", () => {
		const dropped = new Map<string, string>();
		const kept = restartArgv(
			["--model", "opus", "--alias", "first", "--alias", "second", "--alias=third", "prompt"],
			{ "--alias": true },
			dropped,
		);
		expect(kept).toEqual(["--model", "opus"]);
		expect(dropped.get("--alias")).toBe("third");
	});

	it("leaves an unrecognized long option and its value untouched while dropping a value-like inline form", () => {
		expect(restartArgv(["--extension-flag", "value", "--inject", "prompt"])).toEqual([
			"--extension-flag",
			"value",
		]);
		expect(restartArgv(["--extension-flag=value", "--inject", "prompt"])).toEqual(["--extension-flag=value"]);
	});
});
