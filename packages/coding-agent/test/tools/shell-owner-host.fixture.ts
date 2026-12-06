import { ShellOwner, getParkableShellOwnerJob, parkShellOwnerJob } from "../../src/exec/shell-owner";
const [socketPath, sessionId, command, callback] = process.argv.slice(2);
if (!socketPath || !sessionId || !command) throw new Error("Host fixture needs socket, session and command");
const owner = new ShellOwner(socketPath);
const shell = owner.create({});
shell.bindJob({ sessionId, toolCallId: "call", jobId: "native-job", command });
const started = Promise.withResolvers<void>();
void shell.run({ command, speech: callback ? { handler: async () => { throw new Error("Detached host must not service callbacks"); } } : undefined }, (_error, text) => { if (text.includes("started")) started.resolve(); }).catch(error => { console.error(error); process.exitCode = 1; });
await started.promise;
const record = getParkableShellOwnerJob(sessionId);
if (!record || !await parkShellOwnerJob(sessionId, "call")) throw new Error("Host fixture could not transfer its job");
process.stdout.write(JSON.stringify(record) + "\n");
// Deliberately destroy all live JS state; only the independent native owner survives.
process.exit(0);
