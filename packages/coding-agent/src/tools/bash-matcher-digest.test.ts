import { describe, expect, test } from "bun:test";
import { bashMatcherDigest } from "./bash-matcher-digest";

describe("bashMatcherDigest", () => {
	test("removes nested remote body but preserves both outer syntax lines and local suffix", () => {
		const header = "ssh -o BatchMode=yes zysys 'bash -s' <<'REMOTE'\n";
		const suffix = "REMOTE\nsed -i s/a/b/ f\n";
		expect(bashMatcherDigest(`${header}cat > /tmp/x <<'SH'\necho hi\nSH\n${suffix}`)).toBe(header + suffix);
	});

	for (const prefix of [
		"ssh",
		"autossh",
		"mosh",
		"/usr/bin/ssh",
		"A=1 ssh",
		"sudo -n ssh",
		"sudo -u root ssh",
		"env -i A=1 ssh",
		"env -u HOME ssh",
		"nice ssh",
		"nice -n 5 ssh",
		"nice -5 ssh",
		"timeout 30 ssh",
		"timeout -k 2 30 ssh",
		"nohup ssh",
		"setsid -w ssh",
		"exec -a remote ssh",
		"A=1 sudo -u root env B=2 timeout 30 ssh",
	]) {
		test(`recognizes ${prefix}`, () => {
			const header = `${prefix} host << 'E'\n`;
			expect(bashMatcherDigest(`${header}sleep 2\nE\n`)).toBe(`${header}E\n`);
		});
	}

	test("accepts adjacent operators, mixed-quoted delimiters, and tab-stripped closers", () => {
		expect(bashMatcherDigest("ssh host<<E'OF'\nsleep 2\nEOF")).toBe("ssh host<<E'OF'\nEOF");
		expect(bashMatcherDigest("ssh host <<-'E'\n\tsleep 2\n\tE\n")).toBe("ssh host <<-'E'\n\tE\n");
	});

	test("local heredoc bodies are opaque, including apparent remote openers", () => {
		const local = "cat <<'LOCAL'\nssh host <<'REMOTE'\ncat > f <<X\nX\nREMOTE\nLOCAL\n";
		expect(bashMatcherDigest(local)).toBe(local);
	});

	test("consumes mixed local and remote pipeline bodies in opener order", () => {
		const header = "cat <<LOCAL | ssh host <<REMOTE\n";
		expect(bashMatcherDigest(`${header}keep\nLOCAL\nsleep 2\nREMOTE\necho end\n`)).toBe(
			`${header}keep\nLOCAL\nREMOTE\necho end\n`,
		);
	});

	test("consumes multiple heredocs attached to one remote command", () => {
		expect(bashMatcherDigest("ssh host <<A <<B\none\nA\ntwo\nB\n")).toBe("ssh host <<A <<B\nA\nB\n");
	});

	test("keeps local commands before and after remote heredocs", () => {
		const input = "echo local; ssh host <<E\nsleep 2\nE\ncat > out <<L\nkeep\nL\n";
		expect(bashMatcherDigest(input)).toBe("echo local; ssh host <<E\nE\ncat > out <<L\nkeep\nL\n");
	});

	test("ignores operators in quotes and comments, and here-strings", () => {
		for (const command of [
			"ssh host 'cat > f <<EOF'\n",
			'echo "ssh host <<E"\nsleep 2\nE\n',
			"echo ok # ssh host <<E\nsleep 2\nE\n",
			"ssh host <<< 'sleep 2'\necho local\n",
		])
			expect(bashMatcherDigest(command)).toBe(command);
	});

	test("preserves local controls and no-heredoc commands byte-identically", () => {
		for (const command of [
			"cat > out.txt <<'SH'\necho hi\nSH\n",
			"sed -i s/a/b/ f",
			"foo; sleep 2",
			"while :; do sleep 1; done",
			"ssh host 'cat > /tmp/x'",
			"echo ssh <<E\nsleep 2\nE\n",
		])
			expect(bashMatcherDigest(command)).toBe(command);
	});

	test("strips unfinished streamed remote body through EOF", () => {
		expect(bashMatcherDigest("ssh host <<E\nsleep 2")).toBe("ssh host <<E\n");
		expect(bashMatcherDigest("cat <<E\nsleep 2")).toBe("cat <<E\nsleep 2");
	});
});
