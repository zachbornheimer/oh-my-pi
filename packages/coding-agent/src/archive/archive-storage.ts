import type { ArchiveDatabase } from "./archive-database";
import { NeonArchive } from "./neon-archive";
import { NeonArchiveQueries } from "./neon-archive-queries";
import { NeonTranscriptSource } from "./neon-transcript-source";

export function createDurableArchiveReader(database: ArchiveDatabase): NeonArchive {
	return new NeonArchive(new NeonArchiveQueries(database), new NeonTranscriptSource(database));
}
