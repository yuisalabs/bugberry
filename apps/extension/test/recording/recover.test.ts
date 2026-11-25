import { beforeEach, describe, expect, test } from "bun:test"
import type { CaptureEvent } from "@bugberry/capture"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { type ChunkStore, createIndexedDbChunkStore } from "../../lib/drafts/chunk-store"
import { createIndexedDbDraftStore, type DraftStore } from "../../lib/drafts/draft-store"
import { isInterrupted, NO_ROOM_ERROR } from "../../lib/recording/interrupted"
import { type RecoverDeps, recoverInterrupted, salvageVideo } from "../../lib/recording/recover"
import type { ReportDraft, VideoDraft } from "../../lib/shared/types"

// The store builds key ranges from the global, which only a browser has.
Object.assign(globalThis, { IDBKeyRange })

const STARTED = 1000
const NOW = 99_000

let chunks: ChunkStore
let drafts: DraftStore
let fixed: number[]

const fixDuration = async (video: Blob, durationMs: number) => {
  fixed.push(durationMs)
  return new Blob([await video.text(), `|${durationMs}`], { type: "video/webm" })
}

function deps(overrides: Partial<RecoverDeps> = {}): RecoverDeps {
  return { store: drafts, chunks, fixDuration, author: async () => "Ada", now: () => NOW, ...overrides }
}

beforeEach(() => {
  const factory = new IDBFactory()
  chunks = createIndexedDbChunkStore(factory)
  drafts = createIndexedDbDraftStore(factory)
  fixed = []
})

const recording = (fields: Partial<VideoDraft> = {}): VideoDraft => ({
  id: "d",
  createdAt: 1,
  captureType: "video",
  page: { url: "https://app.test/", title: "App" },
  device: { browser: "Chrome 141", os: "Windows", viewport: "1440x900" },
  video: null,
  durationMs: null,
  recordingStartedAt: STARTED,
  debuggerPayload: null,
  debuggerGzip: null,
  status: "recording",
  error: null,
  session: null,
  form: null,
  tabId: 7,
  ...fields,
})

async function saveChunks(list: Array<{ activeMs: number; at: number }>) {
  for (const [n, chunk] of list.entries()) {
    await chunks.append({ draftId: "d", n, take: 0, ...chunk, blob: new Blob([`c${n}`], { type: "video/webm" }) })
  }
}

const log = (t: number, text = String(t)): CaptureEvent => ({ kind: "console", t, level: "log", args: [text] })

async function recovered(): Promise<VideoDraft> {
  return (await drafts.get("d")) as VideoDraft
}

const times = (draft: VideoDraft) => draft.debuggerPayload?.events.map((event) => event.t)

describe("salvageVideo", () => {
  test("chunks become the draft's video, with the last chunk's recording time as its length", async () => {
    await drafts.put(recording())
    await saveChunks([
      { activeMs: 1000, at: 2000 },
      { activeMs: 2000, at: 3000 },
      { activeMs: 2900, at: 3900 },
    ])

    expect(await salvageVideo("d", deps())).toBe("saved")

    const draft = await recovered()
    expect(draft.durationMs).toBe(2900)
    expect(fixed).toEqual([2900])
    expect(await (draft.video as Blob).text()).toBe("c0c1c2|2900")
    expect(await chunks.count("d")).toBe(0)
  })

  test("a draft that already has its video is kept as it is", async () => {
    await drafts.put(recording({ video: new Blob(["whole"]), durationMs: 4000 }))

    expect(await salvageVideo("d", deps())).toBe("kept")
    expect(fixed).toEqual([])
    expect(await ((await recovered()).video as Blob).text()).toBe("whole")
  })

  test("no chunk and no video is nothing to recover", async () => {
    await drafts.put(recording())

    expect(await salvageVideo("d", deps())).toBe("none")
    expect((await recovered()).video).toBeNull()
  })

  test("chunks whose draft is gone are cleared", async () => {
    await saveChunks([{ activeMs: 1000, at: 2000 }])

    expect(await salvageVideo("d", deps())).toBe("none")
    expect(await chunks.count("d")).toBe(0)
  })

  test("a header that can't be written leaves the video as it was joined", async () => {
    await drafts.put(recording())
    await saveChunks([
      { activeMs: 1000, at: 2000 },
      { activeMs: 2000, at: 3000 },
    ])

    expect(await salvageVideo("d", deps({ fixDuration: () => Promise.reject(new Error("bad webm")) }))).toBe("saved")
    expect(await ((await recovered()).video as Blob).text()).toBe("c0c1")
  })

  test("a join that finds no room keeps every chunk and says so on the draft", async () => {
    await drafts.put(recording())
    await saveChunks([
      { activeMs: 1000, at: 2000 },
      { activeMs: 2000, at: 3000 },
    ])
    const full: ChunkStore = { ...chunks, finish: () => Promise.reject(new DOMException("The disk is full", "QuotaExceededError")) }

    expect(await salvageVideo("d", deps({ chunks: full }))).toBe("no-room")

    const draft = await recovered()
    expect(draft.error).toBe(NO_ROOM_ERROR)
    expect(draft.status).toBe("recording")
    expect(draft.video).toBeNull()
    expect(await chunks.count("d")).toBe(2)

    expect(await salvageVideo("d", deps())).toBe("saved")
    expect(await chunks.count("d")).toBe(0)
  })

  test("any other failure of the join is thrown, with every chunk kept", async () => {
    await drafts.put(recording())
    await saveChunks([{ activeMs: 1000, at: 2000 }])
    const broken: ChunkStore = { ...chunks, finish: () => Promise.reject(new Error("aborted")) }

    await expect(salvageVideo("d", deps({ chunks: broken }))).rejects.toThrow("aborted")
    expect(await chunks.count("d")).toBe(1)
    expect((await recovered()).error).toBeNull()
  })
})

describe("recoverInterrupted", () => {
  test("the payload comes from the pages the tab left, cut to the take and its pauses", async () => {
    await drafts.put(
      recording({
        pages: [
          { documentId: "p1", tabId: 7, events: [log(500, "earlier take"), log(2000)], incomplete: [] },
          { documentId: "p2", tabId: 7, events: [log(3500, "paused"), log(5000)], incomplete: [] },
        ],
        livePauses: [{ start: 3000, end: 4000 }],
        livePausedAt: null,
      }),
    )
    await saveChunks([{ activeMs: 4500, at: 5500 }])

    expect(await recoverInterrupted("d", deps())).toBe("recovered")

    const draft = await recovered()
    expect(times(draft)).toEqual([2000, 4000])
    expect(draft.debuggerPayload?.recordingStartedAt).toBe(STARTED)
    expect(draft.debuggerPayload?.pauses).toEqual([{ atMs: 2000, ms: 1000 }])
    expect(draft.recordingStartedAt).toBe(STARTED)
  })

  test("the logs of a draft joined from chunks end at the last chunk", async () => {
    await drafts.put(recording({ pages: [{ documentId: "p1", tabId: 7, events: [log(2000), log(3000), log(3500)], incomplete: [] }] }))
    await saveChunks([
      { activeMs: 1000, at: 2000 },
      { activeMs: 2000, at: 3000 },
    ])

    await recoverInterrupted("d", deps())

    expect(times(await recovered())).toEqual([2000, 3000])
  })

  test("the logs of a draft that had its whole video end where the video does", async () => {
    await drafts.put(
      recording({
        video: new Blob(["whole"]),
        durationMs: 3000,
        livePauses: [{ start: 2000, end: 2500 }],
        pages: [{ documentId: "p1", tabId: 7, events: [log(1500), log(4000), log(4600)], incomplete: [] }],
      }),
    )

    expect(await recoverInterrupted("d", deps())).toBe("recovered")

    const draft = await recovered()
    expect(times(draft)).toEqual([1500, 3500])
    expect(fixed).toEqual([])
    expect(await (draft.video as Blob).text()).toBe("whole")
  })

  test("a pause that was running when it was interrupted ends at the last chunk", async () => {
    await drafts.put(
      recording({
        pages: [{ documentId: "p1", tabId: 7, events: [log(2000), log(3500), log(4500), log(6000)], incomplete: [] }],
        livePauses: [],
        livePausedAt: 3000,
      }),
    )
    await saveChunks([
      { activeMs: 1000, at: 2000 },
      { activeMs: 2000, at: 5000 },
    ])

    await recoverInterrupted("d", deps())

    const draft = await recovered()
    expect(times(draft)).toEqual([2000])
    expect(draft.debuggerPayload?.pauses).toEqual([{ atMs: 2000, ms: 2000 }])
  })

  test("the recovered draft says it was interrupted", async () => {
    await drafts.put(
      recording({
        pages: [{ documentId: "p1", tabId: 7, events: [log(2000)], incomplete: ["truncated"] }],
        liveNotes: [],
        livePauses: [],
        livePausedAt: null,
        error: "an earlier failure",
      }),
    )
    await saveChunks([{ activeMs: 2000, at: 3000 }])

    await recoverInterrupted("d", deps())

    const draft = await recovered()
    expect(draft.endReason).toBe("interrupted")
    expect(draft.debuggerPayload?.incomplete).toEqual(["truncated", "interrupted"])
    expect(draft.status).toBe("editing")
    expect(draft.error).toBeNull()
    expect("pages" in draft).toBe(false)
    expect("liveNotes" in draft).toBe(false)
    expect("livePauses" in draft).toBe(false)
    expect("livePausedAt" in draft).toBe(false)
  })

  test("a draft whose open pages were read at Stop has no logs missing, so it isn't marked", async () => {
    await drafts.put(recording({ pages: [{ documentId: "p1", tabId: 7, events: [log(2000)], incomplete: [] }], livePagesRead: true }))
    await saveChunks([{ activeMs: 2000, at: 3000 }])

    expect(await recoverInterrupted("d", deps())).toBe("recovered")

    const draft = await recovered()
    expect(draft.endReason).toBe("interrupted")
    expect(draft.debuggerPayload?.incomplete).toEqual([])
    expect("livePagesRead" in draft).toBe(false)
  })

  test("notes pinned while recording are kept with their author", async () => {
    await drafts.put(recording({ liveNotes: [{ n: 1, atMs: 500, text: "the button" }] }))
    await saveChunks([{ activeMs: 2000, at: 3000 }])

    await recoverInterrupted("d", deps())

    expect((await recovered()).debuggerPayload?.notes).toEqual([{ n: 1, atMs: 500, text: "the button", author: "Ada" }])
  })

  test("a recovered draft is not queued", async () => {
    await drafts.put(recording())
    await saveChunks([{ activeMs: 2000, at: 3000 }])

    await recoverInterrupted("d", deps())

    const draft = await recovered()
    expect(draft.outbox).toBeUndefined()
    expect(draft.status).not.toBe("queued")
  })

  test("a join that finds no room leaves the draft recording, with its pages", async () => {
    const pages = [{ documentId: "p1", tabId: 7, events: [log(2000)], incomplete: [] }]
    await drafts.put(recording({ pages, livePauses: [{ start: 1500, end: 1600 }] }))
    await saveChunks([{ activeMs: 2000, at: 3000 }])
    const full: ChunkStore = { ...chunks, finish: () => Promise.reject(new DOMException("The disk is full", "QuotaExceededError")) }

    expect(await recoverInterrupted("d", deps({ chunks: full }))).toBe("no-room")

    const draft = await recovered()
    expect(draft).toMatchObject({ status: "recording", error: NO_ROOM_ERROR, pages, livePauses: [{ start: 1500, end: 1600 }], debuggerPayload: null })
    expect(await recoverInterrupted("d", deps())).toBe("recovered")
  })

  test("nothing saved, another status, or no draft is nothing to recover", async () => {
    await drafts.put(recording())
    expect(await recoverInterrupted("d", deps())).toBe("nothing")
    expect(await recovered()).toMatchObject({ status: "recording", debuggerPayload: null })

    await drafts.put(recording({ status: "editing" }))
    await saveChunks([{ activeMs: 2000, at: 3000 }])
    expect(await recoverInterrupted("d", deps())).toBe("nothing")
    expect(await chunks.count("d")).toBe(1)
    expect((await recovered()).video).toBeNull()

    expect(await recoverInterrupted("missing", deps())).toBe("nothing")
  })
})

describe("isInterrupted", () => {
  const idle = { recording: false } as const
  const running = (draftId: string) => ({ recording: true, draftId, tabId: 7, startedAt: STARTED }) as const

  test("a recording draft with chunks and no recording running", () => {
    expect(isInterrupted(recording(), 3, idle)).toBe(true)
    expect(isInterrupted(recording(), 3, running("other"))).toBe(true)
  })

  test("a recording draft with its video and no chunks", () => {
    expect(isInterrupted(recording({ video: new Blob(["v"]) }), 0, idle)).toBe(true)
  })

  test("not while its recording is running", () => {
    expect(isInterrupted(recording(), 3, running("d"))).toBe(false)
  })

  test("not when nothing was saved", () => {
    expect(isInterrupted(recording(), 0, idle)).toBe(false)
  })

  test("not for any other status", () => {
    for (const status of ["editing", "uploading", "queued", "failed"] as const) {
      expect(isInterrupted(recording({ status }), 3, idle)).toBe(false)
    }
    const screenshot = { ...recording(), captureType: "screenshot", screenshot: new Blob(["s"]), annotations: [] } as unknown as ReportDraft
    expect(isInterrupted(screenshot, 3, idle)).toBe(false)
  })
})
