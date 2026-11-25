import { beforeEach, describe, expect, test } from "bun:test"
import { IDBFactory, IDBKeyRange } from "fake-indexeddb"
import { createIndexedDbDraftStore, type DraftStore, LEGACY_DRAFT_DATABASE } from "../../lib/drafts/draft-store"
import type { ReplayDraft, ReportDraft, ScreenshotDraft, VideoDraft } from "../../lib/shared/types"
import { countMediaWrites } from "./media-writes"

// The store builds key ranges from the global, which only a browser has.
Object.assign(globalThis, { IDBKeyRange })

let factory: IDBFactory
let store: DraftStore

const draft = (id: string, createdAt: number): ReportDraft => ({
  id,
  createdAt,
  captureType: "screenshot",
  page: { url: "https://app.test/", title: "App" },
  device: { browser: "Chrome 141", os: "Windows", viewport: "1440x900" },
  screenshot: new Blob(["png-bytes"], { type: "image/png" }),
  debuggerPayload: null,
  debuggerGzip: null,
  status: "editing",
  error: null,
  session: null,
  form: null,
  annotations: [],
})

beforeEach(() => {
  factory = new IDBFactory()
  store = createIndexedDbDraftStore(factory)
})

/** Writes drafts straight into a database, the way an older version of the extension left them, then closes it. */
function seed(name: string, drafts: ReportDraft[]) {
  return new Promise<void>((resolve, reject) => {
    const request = factory.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "id" })
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const transaction = database.transaction("drafts", "readwrite")
      for (const item of drafts) transaction.objectStore("drafts").put(item)
      transaction.oncomplete = () => {
        database.close()
        resolve()
      }
      transaction.onerror = () => reject(transaction.error)
    }
  })
}

const videoDraft = (id: string, createdAt: number, video: Blob | null = new Blob(["video-bytes"], { type: "video/webm" })): VideoDraft => ({
  ...draft(id, createdAt),
  captureType: "video",
  video,
  durationMs: 5000,
  recordingStartedAt: 10,
})

const replayDraft = (id: string, createdAt: number): ReplayDraft => ({
  ...draft(id, createdAt),
  captureType: "replay",
  replay: new Blob(["replay-bytes"]),
  durationMs: 5000,
  recordingStartedAt: 10,
  frames: [0, 500],
})

const range = { startMs: 1000, endMs: 4000 }

/** Every row of one object store in the store's database, read past the store. */
function rows(storeName: string) {
  return new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const request = factory.open("bugberry")
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const database = request.result
      const read = database.transaction(storeName, "readonly").objectStore(storeName).getAll()
      read.onsuccess = () => {
        database.close()
        resolve(read.result)
      }
      read.onerror = () => reject(read.error)
    }
  })
}

const names = async () => (await factory.databases()).map((info) => info.name)

describe("drafts from before the rename", () => {
  test("move from the old database into the new one, which is then the only one", async () => {
    await seed(LEGACY_DRAFT_DATABASE, [draft("before", 1), draft("both", 2)])
    // A copy already in the new database wins over the old one.
    await seed("bugberry", [{ ...draft("both", 2), status: "failed", error: "kept" }])
    const moved = createIndexedDbDraftStore(factory)
    expect((await moved.list()).map((item) => item.id).sort()).toEqual(["before", "both"])
    expect((await moved.get("both"))?.error).toBe("kept")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await names()).toEqual(["bugberry"])
  })

  test("without an old database, none is made", async () => {
    await store.put(draft("a", 1))
    expect(await names()).toEqual(["bugberry"])
  })
})

describe("IndexedDB draft store", () => {
  test("round-trips a draft including its screenshot blob", async () => {
    await store.put(draft("a", 1))
    const loaded = (await store.get("a")) as ScreenshotDraft | null
    expect(loaded?.page.title).toBe("App")
    expect(loaded?.screenshot.type).toBe("image/png")
    expect(await loaded?.screenshot.text()).toBe("png-bytes")
  })

  test("lists newest first and survives reopening", async () => {
    await store.put(draft("old", 1))
    await store.put(draft("new", 2))
    const reopened = createIndexedDbDraftStore(factory)
    expect((await reopened.list()).map((item) => item.id)).toEqual(["new", "old"])
  })

  test("put replaces, delete removes, missing ids return null", async () => {
    await store.put(draft("a", 1))
    await store.put({ ...draft("a", 1), status: "failed", error: "offline" })
    expect((await store.get("a"))?.status).toBe("failed")
    await store.delete("a")
    expect(await store.get("a")).toBeNull()
    expect(await store.get("missing")).toBeNull()
  })
})

describe("saveAnnotations", () => {
  test("stores the shapes on the draft so a reopened draft keeps its blur", async () => {
    const { saveAnnotations } = await import("../../lib/drafts/draft-store")
    await store.put(draft("a", 1))
    const blur = { kind: "blur" as const, from: { x: 1, y: 1 }, to: { x: 40, y: 20 } }
    await saveAnnotations(store, "a", [blur])
    expect(((await store.get("a")) as ScreenshotDraft | null)?.annotations).toEqual([blur])
    await saveAnnotations(store, "missing", [blur])
    expect(await store.get("missing")).toBeNull()
  })
})

describe("media in a store of its own", () => {
  test("a field change writes no media", async () => {
    const writes = countMediaWrites(factory)
    await store.put(videoDraft("v", 1))
    const read = (await store.get("v")) as VideoDraft
    await store.put({ ...read, status: "failed" })
    expect(writes.count()).toBe(1)
    const loaded = (await store.get("v")) as VideoDraft
    expect(loaded.status).toBe("failed")
    expect(await loaded.video?.text()).toBe("video-bytes")
  })

  test("putting the same in-memory draft twice writes its media once", async () => {
    const writes = countMediaWrites(factory)
    const original = videoDraft("v", 1)
    await store.put(original)
    await store.put({ ...original, error: "x" })
    expect(writes.count()).toBe(1)
  })

  test("a new Blob in the same place is written", async () => {
    const writes = countMediaWrites(factory)
    await store.put(videoDraft("v", 1))
    const read = (await store.get("v")) as VideoDraft
    await store.put({ ...read, video: new Blob(["other"]) })
    expect(writes.count()).toBe(2)
    expect(await ((await store.get("v")) as VideoDraft).video?.text()).toBe("other")
  })

  test("a Blob taken away is deleted", async () => {
    await store.put({ ...videoDraft("v", 1), trim: range, trimmed: { range, video: new Blob(["cut"]) } })
    const read = (await store.get("v")) as VideoDraft
    await store.put({ ...read, trimmed: null })
    expect(((await store.get("v")) as VideoDraft).trimmed).toBeNull()
    expect((await rows("media")).filter((row) => row.draftId === "v" && row.name === "trimmed")).toEqual([])
  })

  test("the same content put back after another write wins", async () => {
    const blobA = new Blob(["trim-a"])
    const original = videoDraft("v", 1)
    await store.put({ ...original, trimmed: { range, video: blobA } })
    await store.put({ ...original, trimmed: { range, video: new Blob(["trim-b"]) } })
    await store.put({ ...original, trimmed: { range, video: blobA } })
    expect(await ((await store.get("v")) as VideoDraft).trimmed?.video.text()).toBe("trim-a")
  })

  test("a draft read here and written back after another page replaced its media keeps the newer media", async () => {
    await store.put(videoDraft("v", 1))
    const here = createIndexedDbDraftStore(factory)
    const there = createIndexedDbDraftStore(factory)
    const copy = (await here.get("v")) as VideoDraft
    await there.put({ ...copy, video: new Blob(["newer"]) })
    await here.put({ ...copy, status: "failed" })
    const loaded = (await store.get("v")) as VideoDraft
    expect(loaded.status).toBe("failed")
    expect(await loaded.video?.text()).toBe("newer")
  })

  test("delete removes the draft, its media and its chunks", async () => {
    await store.put(videoDraft("v", 1))
    await store.put(videoDraft("kept", 2))
    await new Promise<void>((resolve, reject) => {
      const request = factory.open("bugberry")
      request.onsuccess = () => {
        const database = request.result
        const transaction = database.transaction("chunks", "readwrite")
        transaction.objectStore("chunks").put({ draftId: "v", n: 0, blob: new Blob(["chunk"]) })
        transaction.oncomplete = () => {
          database.close()
          resolve()
        }
        transaction.onerror = () => reject(transaction.error)
      }
    })
    await store.delete("v")
    expect(await store.get("v")).toBeNull()
    expect((await rows("media")).filter((row) => row.draftId === "v")).toEqual([])
    expect((await rows("chunks")).filter((row) => row.draftId === "v")).toEqual([])
    expect((await rows("media")).map((row) => row.draftId)).toEqual(["kept"])
  })

  test("list puts every draft together from both stores", async () => {
    await store.put(draft("s", 1))
    await store.put(videoDraft("v", 2))
    await store.put(replayDraft("r", 3))
    const listed = await store.list()
    expect(listed.map((item) => item.id)).toEqual(["r", "v", "s"])
    const [replay, video, screenshot] = listed as [ReplayDraft, VideoDraft, ScreenshotDraft]
    expect(await replay.replay.text()).toBe("replay-bytes")
    expect(await video.video?.text()).toBe("video-bytes")
    expect(await screenshot.screenshot.text()).toBe("png-bytes")
  })
})
