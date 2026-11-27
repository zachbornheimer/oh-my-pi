/** @jsxImportSource @oh-my-pi/pi-tui */
/** Compact rendering of recognized capability wakes; source records remain intact in messages. */
import type { JSXNode, Reactive } from "@oh-my-pi/pi-tui";
import type { CapabilityWakeFacts } from "../../../session/transcript/capability-wake";
import { buildBackgroundJobRow } from "./async-cards";
import { StatusBlock, type StatusRow } from "./notices";
import { ToolActivity } from "./panel";

export function buildCapabilityWakeRow(facts: CapabilityWakeFacts): StatusRow {
	const failed = facts.exitCode !== undefined && facts.exitCode !== 0 && Number.isFinite(facts.exitCode)
		? true : facts.state !== undefined && facts.state !== "exited" && facts.state !== "completed";
	const row = buildBackgroundJobRow({ type: facts.aboutType, jobId: facts.aboutId ?? facts.from ?? facts.id, exitCode: facts.exitCode, failed });
	if (typeof facts.morePending !== "number" || facts.morePending < 1) return row;
	const suffix = `— ${Math.trunc(facts.morePending)} more pending`;
	return { parts: [...row.parts, { text: suffix, color: "dim" }], native: { ...row.native, message: [...row.native.message, { t: suffix, s: "dim" }] } };
}

export function CapabilityWake(props: { facts: CapabilityWakeFacts; visible?: Reactive<boolean> }): JSXNode {
	const rows = <StatusBlock rows={[buildCapabilityWakeRow(props.facts)]} />;
	return props.visible === undefined ? rows : <ToolActivity visible={props.visible}>{rows}</ToolActivity>;
}
