import { logger } from "@oh-my-pi/pi-utils";
import type { Composer } from "../../ui/composer";
import { StashEvent, type LeftoverDraft, type StashArchiveRecord } from "../../session/stash-archive";

export interface DraftStashHost {
	readonly composer: Composer;
	appendStashRecord(record: StashArchiveRecord): Promise<void>;
	readLeftoverDrafts(): Promise<LeftoverDraft[]>;
	showStatus(message: string): void;
	updateEditorBorderColor(): void;
}

/** Owns stash gestures, post-send restoration and the persistent draft archive. */
export class DraftStashController {
	constructor(readonly host: DraftStashHost) {}

	stashComposer(): boolean {
		const draft = this.host.composer.stashDraft();
		if (!draft) return false;
		this.#archive({
			event: StashEvent.Stashed,
			id: draft.id,
			at: new Date().toISOString(),
			text: draft.expandedText,
			attachments: draft.attachments,
		});
		this.host.showStatus(`Draft stashed (${this.host.composer.shelvedDraftCount})`);
		this.host.updateEditorBorderColor();
		return true;
	}

	toggle(): void {
		if (this.host.composer.text().trim()) {
			this.stashComposer();
			return;
		}
		if (!this.#restore()) this.host.showStatus("Nothing stashed");
	}

	restoreAfterSend(submittedText: string): void {
		if (submittedText.trim()) this.#restore();
	}

	async recoverLeftovers(): Promise<void> {
		const drafts = await this.host.readLeftoverDrafts();
		for (const draft of drafts) this.host.composer.shelveRecovered(draft.id, draft.text);
		if (drafts.length) this.host.showStatus(`${drafts.length} stashed drafts recovered`);
	}

	#restore(): boolean {
		const draft = this.host.composer.unstashDraft();
		if (!draft) return false;
		this.#archive({ event: StashEvent.Restored, id: draft.id, at: new Date().toISOString() });
		this.host.showStatus(`Draft restored (${this.host.composer.shelvedDraftCount} left)`);
		this.host.updateEditorBorderColor();
		return true;
	}

	#archive(record: StashArchiveRecord): void {
		this.host.appendStashRecord(record).catch(error => {
			logger.warn("Failed to archive stashed draft", { error: String(error) });
		});
	}
}
