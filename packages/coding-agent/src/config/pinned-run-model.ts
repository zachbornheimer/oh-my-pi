/**
 * One model for a whole task or job-widget run.
 *
 * Per-call routing (a role's fallback chain, a router model named `auto`)
 * logs zero-usage errors and breaks prompt-cache reuse across a run's rounds.
 * Both knobs default on. Turn one off to restore the chain walk for that path.
 */
import { register } from "./registry";

/** A task run stays on the model it resolved, unless its role has a configured fallback chain. */
export const cfgPinTaskModel = register({ id: "models.pinTask", type: "boolean", default: true });

/** A job-widget run stays on the first model of the widget role, unless that role has a configured fallback chain. */
export const cfgPinWidgetModel = register({ id: "models.pinWidget", type: "boolean", default: true });
