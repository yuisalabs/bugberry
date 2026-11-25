import type { ReportDraft } from "../shared/types"
import type { RecordingStatus } from "./recording-state"

export const NO_ROOM_ERROR = "There wasn't enough disk space to finish this recording. Free some space, then open this draft again."

/** Whether a draft is an interrupted recording: status `recording`, with chunks or a video, and no recording running for it. */
export function isInterrupted(draft: ReportDraft, chunkCount: number, live: RecordingStatus): boolean {
  if (draft.captureType !== "video" || draft.status !== "recording") return false
  if (live.recording && live.draftId === draft.id) return false
  return chunkCount > 0 || draft.video !== null
}
