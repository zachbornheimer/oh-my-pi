import { describe, expect, test } from "bun:test";
import { bashMatcherDigest } from "./bash-matcher-digest";

/** The repro: an inner heredoc that only the remote host runs. */
const REMOTE = [
	"ssh -o BatchMode=yes zysys 'bash -s' <<'REMOTE'",
	"cat > /tmp/x <<'SH'",
	"echo hi",
	"SH",
	"REMOTE",
].join("\n");

describe("bashMatcherDigest", () => {
	test("removes a heredoc body whose opener's command is a remote shell", () => {
		expect(bashMatcherDigest(REMOTE)).toBe("ssh -o BatchMode=yes zysys 'bash -s' <<'REMOTE'\n");
	});

	test("keeps a local heredoc body", () => {
		const local = "cat > out.txt <<'SH'\necho hi\nSH";
		expect(bashMatcherDigest(local)).toBe(local);
	});

	test("returns a command with no heredoc byte-identical", () => {
		for (const command of ["foo; sleep 2", "while :; do sleep 1; done", "ssh host 'cat > /tmp/x'", "echo ok"]) {
			expect(bashMatcherDigest(command)).toBe(command);
		}
	});

	test("does not treat << inside a quoted string as an opener", () => {
		const quoted = "echo 'ssh host <<'\"'\"'REMOTE'\ncat > /tmp/x\nREMOTE";
		expect(bashMatcherDigest(quoted)).toBe(quoted);
	});

	test("recognizes a remote shell behind an env assignment and a wrapper prefix", () => {
		const wrapped = "FOO=1 sudo -n timeout 30 ssh host 'bash -s' <<TAG\ncat > /tmp/x <<'SH'\nSH\nTAG";
		expect(bashMatcherDigest(wrapped)).toBe("FOO=1 sudo -n timeout 30 ssh host 'bash -s' <<TAG\n");
	});

	test("recognizes autossh and mosh, and a path-qualified ssh", () => {
		for (const opener of ["autossh", "mosh", "/usr/bin/ssh"]) {
			const command = `${opener} host <<'E'\ncat > f <<'X'\nX\nE`;
			expect(bashMatcherDigest(command)).toBe(`${opener} host <<'E'\n`);
		}
	});

	test("removes only the remote body when a local producer pipes into the remote shell", () => {
		const piped = "cat <<'LOCAL'\nkeep me\nLOCAL\n | ssh host 'bash -s' <<'REMOTE'\ncat > /tmp/x\nREMOTE";
		expect(bashMatcherDigest(piped)).toBe("cat <<'LOCAL'\nkeep me\nLOCAL\n | ssh host 'bash -s' <<'REMOTE'\n");
	});

	test("removes a nested heredoc with the outer remote body", () => {
		const nested = "ssh host <<'OUTER'\ncat <<'INNER'\nsecret\nINNER\nOUTER";
		expect(bashMatcherDigest(nested)).toBe("ssh host <<'OUTER'\n");
	});

	test("keeps a heredoc whose opener is a local command chained after the remote shell", () => {
		const chained = "ssh host uptime; cat > out.txt <<'SH'\necho hi\nSH";
		expect(bashMatcherDigest(chained)).toBe(chained);
	});

	test("matches a tab-indented delimiter of a <<- opener", () => {
		const stripped = "ssh host <<-'E'\ncat > f\n\tE";
		expect(bashMatcherDigest(stripped)).toBe("ssh host <<-'E'\n");
	});

	test("leaves an unclosed heredoc in place", () => {
		const unclosed = "ssh host <<'E'\ncat > f";
		expect(bashMatcherDigest(unclosed)).toBe(unclosed);
	});
});
