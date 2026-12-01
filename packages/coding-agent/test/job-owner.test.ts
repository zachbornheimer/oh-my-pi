import { expect, test } from "bun:test";
import * as path from "node:path";
import { brokerJobDirectory } from "../src/tools/job-owner";

const SESSION_ID = "01a20e38-0c54-7748-86d7-d151febf8b89";
const RAW_TOOL_CALL_ID = "call-d383808d-e26c-4f69-9303-3a97b62002b4-148|fc_205f020f-07f0-9dd0-a01f-4574751045bd_0";
const JOB_KEY = "call-39a5f70daefaefcb3bdcf16c1c009f96af0cc910927a9640c8629538da52a6b7";
const JOBS_ROOT = "/tmp/omp-job-owner-conformance";
const OWNER = { script: "/unused/jobowner.sh", jobsRoot: JOBS_ROOT };

test("resumed composite tool calls resolve the same job directory as the shell owner", () => {
	expect(brokerJobDirectory(OWNER, SESSION_ID, RAW_TOOL_CALL_ID)).toBe(path.join(JOBS_ROOT, SESSION_ID, JOB_KEY));
	expect(brokerJobDirectory(OWNER, SESSION_ID, JOB_KEY)).toBe(path.join(JOBS_ROOT, SESSION_ID, JOB_KEY));
	expect(brokerJobDirectory(OWNER, SESSION_ID, `${RAW_TOOL_CALL_ID}-other`)).not.toBe(path.join(JOBS_ROOT, SESSION_ID, JOB_KEY));
});

test("job directory lookup rejects missing identities without escaping its root", () => {
	expect(() => brokerJobDirectory(OWNER, "../session", RAW_TOOL_CALL_ID)).toThrow("session id");
	expect(() => brokerJobDirectory(OWNER, SESSION_ID, "")).toThrow("tool call id");
});
