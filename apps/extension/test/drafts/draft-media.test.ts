import { describe, expect, test } from "bun:test"
import { joinDraft, splitDraft } from "../../lib/drafts/draft-media"
import type { ReplayDraft, ScreenshotDraft, VideoDraft } from "../../lib/shared/types"

const base = {
  createdAt: 1,
  page: { url: "https://app.test/", title: "App" },
  device: { browser: "Chrome 141", os: "Windows", viewport: "1440x900" },
  debuggerPayload: null,
  status: "editing" as const,
  error: null,
  session: null,
  form: null,
}

const range = { startMs: 1000, endMs: 4000 }

function videoDraft(): VideoDraft {
  return {
    ...base,
    id: "v",
    captureType: "video",
    video: new Blob(["full"], { type: "video/webm" }),
    durationMs: 5000,
    recordingStartedAt: 10,
    debuggerGzip: new Blob(["gz"]),
    trim: range,
    trimmed: { range, video: new Blob(["cut"], { type: "video/webm" }) },
    outbox: { screenshot: null, thumbnail: new Blob(["thumb"]), serverUrl: "https://bugberry.test", tries: 2, nextTryAt: 99 },
  }
}

function screenshotDraft(): ScreenshotDraft {
  return {
    ...base,
    id: "s",
    captureType: "screenshot",
    screenshot: new Blob(["png"], { type: "image/png" }),
    debuggerGzip: null,
    annotations: [],
    outbox: { screenshot: new Blob(["exported"]), thumbnail: null, serverUrl: "https://bugberry.test", tries: 0, nextTryAt: 5 },
  }
}

function replayDraft(): ReplayDraft {
  return {
    ...base,
    id: "r",
    captureType: "replay",
    replay: new Blob(["stream"]),
    durationMs: 3000,
    recordingStartedAt: 10,
    frames: [0, 500],
    debuggerGzip: null,
  }
}

describe("splitDraft and joinDraft", () => {
  test("a video draft splits into its fields and its Blobs, and joins back equal", () => {
    const draft = videoDraft()
    const { record, media } = splitDraft(draft)
    expect(Object.keys(media).sort()).toEqual(["debuggerGzip", "outboxThumbnail", "trimmed", "video"])
    expect(record.video).toBeNull()
    expect(record.debuggerGzip).toBeNull()
    expect(record.trimmed).toEqual({ range })
    expect((record.outbox as { thumbnail: unknown }).thumbnail).toBeNull()
    expect(JSON.stringify(record)).not.toContain("{}")

    const joined = joinDraft(record, media) as VideoDraft
    expect(joined).toEqual(draft)
    expect(joined.video).toBe(draft.video)
    expect(joined.trimmed?.video).toBe(draft.trimmed!.video)
    expect(joined.debuggerGzip).toBe(draft.debuggerGzip)
    expect(joined.outbox?.thumbnail).toBe(draft.outbox!.thumbnail)
  })

  test("a screenshot draft keeps its outbox picture apart from its screenshot", () => {
    const draft = screenshotDraft()
    const { record, media } = splitDraft(draft)
    expect(media.screenshot).toBe(draft.screenshot)
    expect(media.outboxScreenshot).toBe(draft.outbox!.screenshot!)
    expect(media.screenshot).not.toBe(media.outboxScreenshot!)

    const joined = joinDraft(record, media) as ScreenshotDraft
    expect(joined).toEqual(draft)
    expect(joined.screenshot).toBe(draft.screenshot)
    expect(joined.outbox?.screenshot).toBe(draft.outbox!.screenshot)
  })

  test("a trimmed video whose Blob is missing joins as no trim made", () => {
    const { record } = splitDraft(videoDraft())
    const joined = joinDraft(record, {}) as VideoDraft
    expect(joined.trimmed).toBeNull()
    expect(joined.video).toBeNull()
  })

  test("a screenshot or a replay without its Blob is no draft", () => {
    expect(joinDraft(splitDraft(screenshotDraft()).record, {})).toBeNull()
    expect(joinDraft(splitDraft(replayDraft()).record, {})).toBeNull()
  })

  test("a replay joins back with its stream", () => {
    const draft = replayDraft()
    const { record, media } = splitDraft(draft)
    expect(Object.keys(media)).toEqual(["replay"])
    const joined = joinDraft(record, media) as ReplayDraft
    expect(joined).toEqual(draft)
    expect(joined.replay).toBe(draft.replay)
  })

  test("splitting does not change the draft it was given", () => {
    const draft = videoDraft()
    const video = draft.video
    const cut = draft.trimmed!.video
    const thumbnail = draft.outbox!.thumbnail
    splitDraft(draft)
    expect(draft.video).toBe(video)
    expect(draft.trimmed!.video).toBe(cut)
    expect(draft.outbox!.thumbnail).toBe(thumbnail)
  })
})
