import * as path from "node:path";

/** Container extensions treated as video. Mirrors the video subset of the local-protocol binary list. */
const VIDEO_EXTENSION_LOOKUP: Record<string, true> = {
	".mp4": true,
	".mov": true,
	".mkv": true,
	".webm": true,
	".m4v": true,
	".avi": true,
	".wmv": true,
};

/** True when the path names a video container we handle through ffmpeg. */
export function isVideoPath(filePath: string): boolean {
	return VIDEO_EXTENSION_LOOKUP[path.extname(filePath).toLowerCase()] === true;
}
