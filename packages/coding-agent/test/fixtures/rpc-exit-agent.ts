export {};
const file = Bun.env.RPC_TEST_FILE;
if (Bun.env.RPC_TEST_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
if (Bun.env.RPC_TEST_BEFORE_READY === "1") process.exit(137);
process.stdout.write(`${JSON.stringify({ type: "ready", sessionFile: file || null })}\n`);
for await (const raw of console) {
	const command = JSON.parse(raw);
	if (Bun.env.RPC_TEST_EXIT) process.exit(Number(Bun.env.RPC_TEST_EXIT));
	if (command.type === "new_session") {
		if (Bun.env.RPC_TEST_NEXT_FILE) process.stdout.write(`${JSON.stringify({ type: "session_identity", sessionFile: Bun.env.RPC_TEST_NEXT_FILE })}\n`);
		process.stdout.write(`${JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: { cancelled: !Bun.env.RPC_TEST_NEXT_FILE } })}\n`);
	} else if (Bun.env.RPC_TEST_BAD_OUTPUT === "1") process.stdout.write("{broken\n");
	else process.stdout.write(`${JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: {} })}\n`);
}
