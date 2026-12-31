/**
 * Startup watchdog: until a mode runner takes over, report the deepest in-flight
 * startup phase on stderr every 10s so an indefinite hang diagnoses itself.
 */
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { getLogPath } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import chalk from "@oh-my-pi/pi-utils/chalk";

const STARTUP_WATCHDOG_INTERVAL_MS = 10_000;
let startupWatchdogTimer: NodeJS.Timeout | undefined;
let startupWatchdogActive = false;
let startupWatchdogStartedAt = 0;

export function startStartupWatchdog(): void {
	startupWatchdogActive = true;
	startupWatchdogStartedAt = Date.now();
	resumeStartupWatchdog();
}

/** Resume after an interactive prompt, if startup is still being watched. */
export function resumeStartupWatchdog(): void {
	if (isBunTestRuntime() || !startupWatchdogActive || startupWatchdogTimer) return;
	startupWatchdogTimer = setInterval(() => {
		const elapsed = Math.round((Date.now() - startupWatchdogStartedAt) / 1000);
		const phase = logger.openSpanPath().join(" > ") || "module load / pre-phase work";
		process.stderr.write(
			`${chalk.yellow(`Still starting after ${elapsed}s`)}${chalk.dim(` — phase: ${phase}`)}\n` +
				`${chalk.dim(`  logs: ${getLogPath()} · re-run with PI_DEBUG_STARTUP=1 for streaming phase markers`)}\n`,
		);
	}, STARTUP_WATCHDOG_INTERVAL_MS);
	startupWatchdogTimer.unref?.();
}

/** Pause while an interactive prompt legitimately waits on the user. */
export function pauseStartupWatchdog(): void {
	clearInterval(startupWatchdogTimer);
	startupWatchdogTimer = undefined;
}

/** Permanently stop watching: a mode runner now owns the terminal. */
export function stopStartupWatchdog(): void {
	startupWatchdogActive = false;
	pauseStartupWatchdog();
}
