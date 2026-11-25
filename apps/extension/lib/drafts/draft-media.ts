import type { DraftOutbox, ReportDraft, VideoDraft } from "../shared/types"

export const MEDIA_NAMES = ["video", "trimmed", "screenshot", "replay", "debuggerGzip", "outboxScreenshot", "outboxThumbnail"] as const
export type MediaName = (typeof MEDIA_NAMES)[number]

/** A draft as the `drafts` store keeps it: every Blob taken out. */
export type StoredDraft = { id: string } & Record<string, unknown>

type Media = Partial<Record<MediaName, Blob>>

/** Each Blob leaves a null behind, so the record never holds one and a field write never copies one. */
export function splitDraft(draft: ReportDraft): { record: StoredDraft; media: Media } {
  const record: StoredDraft = { ...draft }
  const media: Media = {}
  const take = (name: MediaName, blob: Blob | null | undefined) => {
    if (blob) media[name] = blob
  }

  take("debuggerGzip", draft.debuggerGzip)
  record.debuggerGzip = null
  if (draft.captureType === "screenshot") {
    take("screenshot", draft.screenshot)
    record.screenshot = null
  } else if (draft.captureType === "replay") {
    take("replay", draft.replay)
    record.replay = null
  } else {
    take("video", draft.video)
    record.video = null
    if (draft.trimmed) {
      take("trimmed", draft.trimmed.video)
      record.trimmed = { range: draft.trimmed.range }
    }
  }
  if (draft.outbox) {
    take("outboxScreenshot", draft.outbox.screenshot)
    take("outboxThumbnail", draft.outbox.thumbnail)
    record.outbox = { ...draft.outbox, screenshot: null, thumbnail: null }
  }
  return { record, media }
}

/** Null when a Blob the draft's kind can't do without is missing (a screenshot's picture, a replay's stream). */
export function joinDraft(record: StoredDraft, media: Media): ReportDraft | null {
  const draft: Record<string, unknown> = { ...record, debuggerGzip: media.debuggerGzip ?? null }
  if (record.captureType === "screenshot") {
    if (!media.screenshot) return null
    draft.screenshot = media.screenshot
  } else if (record.captureType === "replay") {
    if (!media.replay) return null
    draft.replay = media.replay
  } else {
    draft.video = media.video ?? null
    const trimmed = record.trimmed as Pick<NonNullable<VideoDraft["trimmed"]>, "range"> | null | undefined
    // Without its file a trim has to be cut again, as if it had never been.
    if (trimmed) draft.trimmed = media.trimmed ? { range: trimmed.range, video: media.trimmed } : null
  }
  const outbox = record.outbox as DraftOutbox | null | undefined
  if (outbox) draft.outbox = { ...outbox, screenshot: media.outboxScreenshot ?? null, thumbnail: media.outboxThumbnail ?? null }
  return draft as unknown as ReportDraft
}
