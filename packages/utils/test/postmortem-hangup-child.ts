/** Child of postmortem-hangup.test.ts: raises a real SIGHUP against OMP's handlers; argv says whether to outlive it. */
import * as postmortem from "../src/postmortem";

const outlive = process.argv[2] === "keep";
postmortem.installProcessHandlers();
postmortem.ignoreHangupWhile(() => outlive);
process.kill(process.pid, "SIGHUP");
// Real clock: fake timers cannot drive a kernel signal or the exit it causes.
setTimeout(() => {
	process.stdout.write("survived");
	process.exit(0);
}, 500);
