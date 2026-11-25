import { beforeEach, expect, test } from "bun:test"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { takeOutOfQueue } from "../../lib/drafts/draft-lock"
import { createIndexedDbDraftStore, type DraftStore, saveAnnotations } from "../../lib/drafts/draft-store"
import { createDraftWriter } from "../../lib/drafts/draft-writer"
import { createOutboxRunner } from "../../lib/drafts/outbox-runner"
import { createSentAwayStorage, type SentAway } from "../../lib/drafts/sent-away"
import { draftKept } from "../../lib/review/review-draft"
import { prepareVideo } from "../../lib/review/trim-send"
import { submitDraft, type UploadDeps } from "../../lib/review/upload"
import { ApiError, type BugberryApi, type UploadSession } from "../../lib/server/api"
import type { ReportForm, ScreenshotDraft, UploadTarget, VideoDraft } from "../../lib/shared/types"
import { countMediaWrites } from "./media-writes"

// The store builds key ranges from the global, which only a browser has.
Object.assign(globalThis, { IDBKeyRange })

const SERVER = "https://bb.test"
const form: ReportForm = { workspaceId: "w1", projectId: "p1", title: "Pay fails", description: "", priority: "high", visibility: "internal" }
const target = (name: string): UploadTarget => ({ method: "PUT", url: `https://up.test/${name}`, headers: {} })

const base = {
  createdAt: 1,
  page: { url: "https://app.test/pay", title: "Pay" },
  device: { browser: "Chrome 141", os: "Windows", viewport: "1440x900" },
  debuggerPayload: {
    version: 1 as const,
    capturedAt: 1,
    recordingStartedAt: 1000,
    incomplete: [],
    events: [{ kind: "console" as const, t: 3000, level: "error" as const, args: ["boom"] }],
  },
  debuggerGzip: null,
  status: "editing" as const,
  error: null,
  session: null,
  form: null,
}

const video = (overrides: Partial<VideoDraft> = {}): VideoDraft => ({
  ...base,
  id: "v1",
  captureType: "video",
  video: new Blob(["0123456789abcdef"], { type: "video/webm" }),
  durationMs: 42_000,
  recordingStartedAt: 1000,
  ...overrides,
})

const screenshot = (overrides: Partial<ScreenshotDraft> = {}): ScreenshotDraft => ({
  ...base,
  id: "s1",
  captureType: "screenshot",
  screenshot: new Blob(["png-bytes"], { type: "image/png" }),
  annotations: [],
  ...overrides,
})

const queuedOutbox = {
  screenshot: null,
  thumbnail: new Blob(["thumb"], { type: "image/jpeg" }),
  serverUrl: SERVER,
  tries: 0,
  nextTryAt: 0,
}

let factory: IDBFactory
let store: DraftStore
let writes: ReturnType<typeof countMediaWrites>

beforeEach(() => {
  factory = new IDBFactory()
  store = createIndexedDbDraftStore(factory)
})

/** Stores `draft` and counts only the media written after it. */
async function seed(draft: VideoDraft | ScreenshotDraft) {
  writes = countMediaWrites(factory)
  await store.put(draft)
  writes.reset()
}

function uploadDeps(session: UploadSession, putFile: UploadDeps["putFile"] = async () => {}): UploadDeps {
  return {
    api: {
      createUpload: async () => session,
      finalize: async (id) => ({ id, uploadStatus: "ready" as const, reportUrl: `${SERVER}/r/${id}`, shareUrl: `${SERVER}/s/${id}` }),
    },
    store,
    putFile,
    sleep: async () => {},
    serverUrl: SERVER,
  }
}

const session = (overrides: Partial<UploadSession> = {}): UploadSession => ({
  reportId: "r1",
  reportUrl: `${SERVER}/r/r1`,
  shareUrl: `${SERVER}/s/r1`,
  mediaUpload: target("media"),
  mediaParts: null,
  debuggerUpload: target("debugger"),
  thumbnailUpload: null,
  ...overrides,
})

test("ten form saves through the draft writer write no media", async () => {
  await seed(video())
  const write = createDraftWriter(store)
  for (let n = 0; n < 10; n++) await write("v1", (draft) => ({ ...draft, form: { ...form, title: `Pay fails ${n}` } }))
  expect((await store.get("v1"))?.form?.title).toBe("Pay fails 9")
  expect(writes.count()).toBe(0)
})

test("saving annotations writes no media", async () => {
  await seed(screenshot())
  const blur = { kind: "blur" as const, from: { x: 1, y: 2 }, to: { x: 30, y: 40 } }
  await saveAnnotations(store, "s1", [blur])
  expect(((await store.get("s1")) as ScreenshotDraft).annotations).toEqual([blur])
  expect(writes.count()).toBe(0)
})

test("taking a queued draft out of the queue writes no media", async () => {
  await seed(screenshot({ status: "queued", form, outbox: { ...queuedOutbox, screenshot: new Blob(["exported"]) } }))
  expect(await takeOutOfQueue(store, "s1", async (_name, work) => work())).toBe("taken")
  expect((await store.get("s1"))?.status).toBe("editing")
  expect(writes.count()).toBe(0)
})

test("keeping a draft with new notes writes no media", async () => {
  await seed(video({ debuggerGzip: new Blob(["gzip"]) }))
  await createDraftWriter(store)("v1", (draft) => draftKept(draft, form, [{ n: 1, atMs: 500, text: "here", author: "you" }]))
  expect((await store.get("v1"))?.form).toEqual(form)
  expect(writes.count()).toBe(0)
})

test("preparing an untrimmed video writes no media", async () => {
  await seed(video())
  const draft = (await store.get("v1")) as VideoDraft
  await prepareVideo(draft, { store, trimVideo: async () => new Blob(["never"]) })
  expect(((await store.get("v1")) as VideoDraft).sendStarted).toBe(true)
  expect(writes.count()).toBe(0)
})

test("preparing a trimmed video writes only the trimmed video", async () => {
  await seed(video({ trim: { startMs: 6_000, endMs: 35_000 } }))
  const draft = (await store.get("v1")) as VideoDraft
  await prepareVideo(draft, { store, trimVideo: async () => new Blob(["cut"]) })
  expect(writes.count()).toBe(1)
})

test("a send in one PUT writes only the encoded payload", async () => {
  await seed(video())
  const draft = (await store.get("v1")) as VideoDraft
  await submitDraft("v1", form, draft.video!, uploadDeps(session()))
  expect(writes.count()).toBe(1)
})

test("a send in four parts writes only the encoded payload", async () => {
  await seed(video())
  const draft = (await store.get("v1")) as VideoDraft
  const parts = { partSize: 4, parts: [target("p1"), target("p2"), target("p3"), target("p4")] }
  const sent: string[] = []
  const deps = uploadDeps(session({ mediaUpload: null, mediaParts: parts }), async (to) => void sent.push(to.url))
  await submitDraft("v1", form, draft.video!, deps)
  expect(sent.filter((url) => url.includes("/p"))).toHaveLength(4)
  expect(writes.count()).toBe(1)
})

test("an outbox flush that fails on the network writes no media", async () => {
  await seed(video({ status: "queued", form, debuggerGzip: new Blob(["gzip"]), outbox: queuedOutbox }))
  let stored: SentAway[] | null = null
  const unreachable: UploadDeps["putFile"] = async () => {
    throw new ApiError(0, "network", "Upload interrupted")
  }
  const flush = createOutboxRunner({
    store,
    settings: async () => ({ serverUrl: SERVER }),
    apiFor: () => ({}) as BugberryApi,
    uploadDeps: () => uploadDeps(session(), unreachable),
    online: () => true,
    now: () => 1_000_000,
    sentAway: createSentAwayStorage({ get: async () => stored, set: async (value) => void (stored = value) }),
    setLastWorkspace: async () => {},
  })
  expect(await flush()).toEqual({ sent: 0, waiting: 1 })
  expect((await store.get("v1"))?.outbox?.lastError).toBe("network")
  expect(writes.count()).toBe(0)
})
