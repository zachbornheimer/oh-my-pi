import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type SourceTaggedImage, imageAttachmentSource, tagImageAttachmentSource } from "./image-source";

export { isVideoPath } from "@oh-my-pi/pi-utils";

/** A contact-sheet image tagged with the original local video path. */
export type VideoPreviewImage = SourceTaggedImage;

/** Create a model-ready contact-sheet image tagged with its original video path and optional durable copy. */
export function createVideoPreviewImage(
	preview: ImageContent,
	sourcePath: string,
	extra?: { readonly keptPath?: string; readonly videoId?: string },
): VideoPreviewImage {
	return tagImageAttachmentSource(preview, sourcePath, "video", extra);
}

/**
 * Return the original video path associated with a generated contact-sheet
 * image, via the shared attachment-source tag (see {@link tagImageAttachmentSource}).
 * Returns undefined for untagged images and for image-file (non-video) sources.
 */
export function videoPreviewSource(preview: ImageContent): string | undefined {
	const source = imageAttachmentSource(preview);
	return source?.kind === "video" ? source.path : undefined;
}
