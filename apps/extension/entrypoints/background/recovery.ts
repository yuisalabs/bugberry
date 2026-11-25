import { withWebmDuration } from "@bugberry/capture"
import { createIndexedDbChunkStore } from "../../lib/drafts/chunk-store"
import type { DraftStore } from "../../lib/drafts/draft-store"
import type { RecoveryDeps } from "../../lib/recording/recording-controller"
import type { RecordingFlowDeps } from "../../lib/recording/recording-flow"
import { recoverInterrupted, type RecoverDeps, salvageVideo } from "../../lib/recording/recover"
import { RECORDER_BUILD } from "./on-message"

/** What the recording flow and controller need to put a recording back together from its saved chunks. */
export function recordingRecovery(store: DraftStore, author: () => Promise<string>): Pick<RecordingFlowDeps, "salvage"> & RecoveryDeps {
  const chunks = createIndexedDbChunkStore()
  const deps: RecoverDeps = { store, chunks, fixDuration: withWebmDuration, author, now: Date.now }
  return {
    salvage: (draftId) => salvageVideo(draftId, deps),
    chunkCount: (draftId) => chunks.count(draftId),
    recover: (draftId) => recoverInterrupted(draftId, deps),
    recorderBuild: RECORDER_BUILD,
  }
}
