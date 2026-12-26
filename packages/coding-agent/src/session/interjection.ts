import type { MessageAttribution } from "@oh-my-pi/pi-ai";
import type { CustomMessageContent, CustomMessagePayload } from "./messages";

/** `customType` of an interjection that names none. */
export const DEFAULT_INTERJECTION_TYPE = "interjection";

/** Delivery channels shared with `sendCustomMessage`. */
export type InterjectionDelivery = "steer" | "followUp" | "nextTurn" | "aside";

/**
 * Text harness code or an extension puts in front of the agent: `prompt` is what the agent reads.
 * The same shape drives `AgentSession.interject` and the extension API's `pi.interject`.
 */
export interface SessionInterjection<T = unknown> {
	/** Text, or content blocks when a caller forwards a message that carries images. */
	prompt: CustomMessageContent;
	/** Row type, for renderers and de-duplication; default `interjection`. */
	customType?: string;
	/** Omitted: the session's default delivery. `aside`: next step boundary mid-run, a new turn when idle. */
	deliverAs?: InterjectionDelivery;
	triggerTurn?: boolean;
	queueChipText?: string;
	/** Paint the row in the transcript; default false. */
	display?: boolean;
	/** `user` for rows the user authored or chose to share; default `agent`. */
	attribution?: MessageAttribution;
	details?: T;
}

export interface InterjectionDeliveryOptions {
	triggerTurn?: boolean;
	deliverAs?: InterjectionDelivery;
	queueChipText?: string;
}

/** The custom message and delivery options an interjection stands for. */
export function interjectionToCustomMessage<T>(interjection: SessionInterjection<T>): {
	message: CustomMessagePayload<T>;
	options: InterjectionDeliveryOptions;
} {
	const { prompt, deliverAs, triggerTurn, queueChipText, customType, display, attribution, details } = interjection;
	return {
		message: {
			customType: customType ?? DEFAULT_INTERJECTION_TYPE,
			content: prompt,
			display: display ?? false,
			attribution: attribution ?? "agent",
			...(details === undefined ? {} : { details }),
		},
		options: {
			...(deliverAs === undefined ? {} : { deliverAs }),
			...(triggerTurn === undefined ? {} : { triggerTurn }),
			...(queueChipText === undefined ? {} : { queueChipText }),
		},
	};
}
