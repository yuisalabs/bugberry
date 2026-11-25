import type { ChunkStore } from "../drafts/chunk-store"
import type { DraftStore } from "../drafts/draft-store"
import type { PauseSpan } from "../review/review-data"
import type { ReportDraft } from "../shared/types"
import { pickCustomFields } from "./custom-fields"
import { emptyPayload, recordedPayload, signedNotes } from "./recording-flow"
import type { RecordingStatus } from "./recording-state"

export interface RecoverDeps {
  store: DraftStore
  chunks: ChunkStore
  fixDuration(video: Blob, durationMs: number): Promise<Blob>
  author(): Promise<string>
  now(): number
}

export const NO_ROOM_ERROR = "There wasn't enough disk space to finish this recording. Free some space, then open this draft again."

/** Joins the draft's chunks into its video. "kept": it already had one. "none": nothing was saved. */
export async function salvageVideo(
  draftId: string,
  deps: Pick<RecoverDeps, "store" | "chunks" | "fixDuration">,
): Promise<"saved" | "kept" | "none" | "no-room"> {
  const draft = await deps.store.get(draftId)
  if (draft?.captureType === "video" && draft.video) return "kept"
  const saved = await deps.chunks.read(draftId)
  const last = saved.at(-1)
  if (!last) return "none"
  const raw = new Blob(saved.map((chunk) => chunk.blob), { type: "video/webm" })
  const video = await deps.fixDuration(raw, last.activeMs).catch(() => raw)
  try {
    if (await deps.chunks.finish(draftId, video, last.activeMs)) return "saved"
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== "QuotaExceededError") throw error
    const current = await deps.store.get(draftId)
    if (current) await deps.store.put({ ...current, error: NO_ROOM_ERROR })
    return "no-room"
  }
  // The draft was deleted meanwhile: its chunks belong to nothing.
  await deps.chunks.clear(draftId)
  return "none"
}

/** Whether a draft is an interrupted recording: status `recording`, with chunks or a video, and no recording running for it. */
export function isInterrupted(draft: ReportDraft, chunkCount: number, live: RecordingStatus): boolean {
  if (draft.captureType !== "video" || draft.status !== "recording") return false
  if (live.recording && live.draftId === draft.id) return false
  return chunkCount > 0 || draft.video !== null
}

/** Recovers one interrupted draft whose pages are gone: video, payload from its flushed pages, status `editing`. */
export async function recoverInterrupted(draftId: string, deps: RecoverDeps): Promise<"recovered" | "no-room" | "nothing"> {
  const draft = await deps.store.get(draftId)
  if (draft?.captureType !== "video" || draft.status !== "recording") return "nothing"
  const lastChunk = (await deps.chunks.read(draftId)).at(-1)
  const outcome = await salvageVideo(draftId, deps)
  if (outcome === "none") return "nothing"
  if (outcome === "no-room") return "no-room"

  // `finish` wrote the video past the draft read above, so that copy would put it back to null.
  const current = await deps.store.get(draftId)
  if (current?.captureType !== "video") return "nothing"
  const startedAt = current.recordingStartedAt ?? current.createdAt
  const finished = current.livePauses ?? []
  const pausedTime = finished.reduce((total, pause) => total + (pause.end - pause.start), 0)
  // The logs stop where the video does: at the last chunk written, or after a whole video's length and its pauses.
  // The latter assumes the recorder's clock began at `recordingStartedAt`.
  const end = outcome === "saved" && lastChunk ? lastChunk.at : startedAt + (current.durationMs ?? 0) + pausedTime
  // A pause still running ends with the video, as one running at Stop ends at Stop.
  const running: PauseSpan[] = current.livePausedAt == null ? [] : [{ start: current.livePausedAt, end: Number.POSITIVE_INFINITY }]
  const pauses = [...finished, ...running].filter((pause) => pause.start < end).map((pause) => ({ start: pause.start, end: Math.min(pause.end, end) }))
  const stored = (current.pages ?? []).map((page) => ({ ...page, events: page.events.filter((event) => event.t <= end) }))
  const tabId = current.tabId
  // The SDK's data describes the app on the recorded tab, so other tabs' pages take no part.
  const recordedPages = stored.filter((page) => tabId === undefined || (page.tabId ?? tabId) === tabId)

  const debuggerPayload = recordedPayload({
    startedAt,
    pauses,
    stored,
    current: [],
    base: emptyPayload(startedAt, deps.now()),
    extraIncomplete: current.livePagesRead ? [] : ["interrupted"],
    notes: await signedNotes(current.liveNotes ?? [], () => deps.author()),
    customFields: pickCustomFields(null, recordedPages, deps.now()) ?? null,
  })
  const { pages: _pages, liveNotes: _notes, livePauses: _pauses, livePausedAt: _pausedAt, livePagesRead: _read, ...rest } = current
  await deps.store.put({ ...rest, debuggerPayload, recordingStartedAt: startedAt, endReason: "interrupted", status: "editing", error: null })
  return "recovered"
}
