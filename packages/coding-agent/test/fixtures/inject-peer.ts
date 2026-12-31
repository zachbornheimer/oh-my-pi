/**
 * Spawn the typed inject-test peer, collect its stdout facts, and stop children
 * this fixture started.
 */
import { spawn as launchProcess, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { waitFor } from "./daemon-harness";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..", "..");
const PROGRAM = path.resolve(import.meta.dir, "inject-peer-program.ts");

export interface PeerDelivery {
	body: string;
	inject: string;
	to: string;
	from: string;
}

export interface PeerLine {
	ready?: boolean;
	pid?: number;
	delivered?: PeerDelivery;
}

export interface PeerConfig {
	sessionId?: string;
	continuationOf?: string;
	sessionFile?: string;
	mode?: "ok" | "fail";
}

interface SpawnedProcess {
	pid: number;
	kill(): void;
	exited: Promise<number>;
}

export interface StartedPeer {
	proc: SpawnedProcess;
	lines: PeerLine[];
	stderr: () => string;
}

const spawned: SpawnedProcess[] = [];

export function startPeer(config: PeerConfig = {}): Promise<StartedPeer> {
	const child = launchProcess(process.execPath, [PROGRAM], {
		cwd: PACKAGE_DIR,
		env: peerEnvironment(config),
		stdio: ["ignore", "pipe", "pipe"],
	});
	const proc = remember(child);
	const lines: PeerLine[] = [];
	const stderr = captureText(child.stderr);
	captureJson(child.stdout, lines);
	return waitFor(() => lines.find(line => line.ready === true), "test peer ready", 30_000).then(() => ({
		proc,
		lines,
		stderr,
	}));
}

export async function stopPeers(): Promise<void> {
	for (const proc of spawned.splice(0)) {
		try {
			proc.kill();
		} catch {
			// Already exited.
		}
		await proc.exited.catch(() => undefined);
	}
}

function peerEnvironment(config: PeerConfig): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, PEER_MODE: config.mode ?? "ok" };
	assignOrDelete(env, "PEER_SESSION_ID", config.sessionId);
	assignOrDelete(env, "PEER_CONTINUATION_OF", config.continuationOf);
	assignOrDelete(env, "PEER_SESSION_FILE", config.sessionFile);
	return env;
}

function assignOrDelete(env: NodeJS.ProcessEnv, key: string, value: string | undefined): void {
	if (value) env[key] = value;
	else delete env[key];
}

function remember(child: ChildProcess): SpawnedProcess {
	const { promise: exited, resolve: markExited } = Promise.withResolvers<number>();
	child.once("exit", code => markExited(code ?? 1));
	const proc: SpawnedProcess = {
		pid: child.pid ?? 0,
		kill: () => {
			child.kill();
		},
		exited,
	};
	spawned.push(proc);
	return proc;
}

function captureJson(stream: Readable | null, lines: PeerLine[]): void {
	readLines(stream, line => {
		const parsed = parsePeerLine(line);
		if (parsed) lines.push(parsed);
	});
}

function captureText(stream: Readable | null): () => string {
	let text = "";
	readLines(stream, line => {
		text += `${line}\n`;
	});
	return () => text;
}

function readLines(stream: Readable | null, onLine: (line: string) => void): void {
	if (!stream) return;
	createInterface({ input: stream }).on("line", text => {
		const line = text.trim();
		if (line) onLine(line);
	});
}

function parsePeerLine(line: string): PeerLine | undefined {
	try {
		return JSON.parse(line) as PeerLine;
	} catch {
		return undefined;
	}
}
