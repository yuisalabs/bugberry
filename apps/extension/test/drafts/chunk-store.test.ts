import { beforeEach, describe, expect, onTestFinished, test } from "bun:test"
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb"
import { type ChunkStore, createIndexedDbChunkStore, type RecordingChunk } from "../../lib/drafts/chunk-store"
import { createIndexedDbDraftStore, type DraftStore } from "../../lib/drafts/draft-store"
import type { VideoDraft } from "../../lib/shared/types"

// The store builds key ranges from the global, which only a browser has.
Object.assign(globalThis, { IDBKeyRange })

let factory: IDBFactory
let chunks: ChunkStore
let drafts: DraftStore

beforeEach(() => {
  factory = new IDBFactory()
  chunks = createIndexedDbChunkStore(factory)
  drafts = createIndexedDbDraftStore(factory)
})

const chunk = (draftId: string, n: number, take = 0): RecordingChunk => ({
  draftId,
  n,
  take,
  activeMs: n * 1000,
  at: 1_700_000_000_000 + n * 1000,
  blob: new Blob([`${draftId}-${n}`], { type: "video/webm" }),
})

const videoDraft = (id: string): VideoDraft => ({
  id,
  createdAt: 1,
  captureType: "video",
  page: { url: "https://app.test/", title: "App" },
  device: { browser: "Chrome 141", os: "Windows", viewport: "1440x900" },
  video: null,
  durationMs: 0,
  recordingStartedAt: 10,
  debuggerPayload: null,
  debuggerGzip: null,
  status: "editing",
  error: null,
  session: null,
  form: null,
})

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

const texts = (list: RecordingChunk[]) => Promise.all(list.map((item) => item.blob.text()))

describe("chunk store", () => {
  test("chunks come back in the order they were written", async () => {
    for (const n of [0, 1, 2, 10, 11]) await chunks.append(chunk("d", n))

    const read = await chunks.read("d")
    expect(read.map((item) => item.n)).toEqual([0, 1, 2, 10, 11])
    expect(await texts(read)).toEqual(["d-0", "d-1", "d-2", "d-10", "d-11"])
    expect(read[2]).toMatchObject({ draftId: "d", take: 0, activeMs: 2000, at: 1_700_000_002_000 })
  })

  test("read returns the latest take only", async () => {
    await chunks.append(chunk("d", 0, 0))
    await chunks.append(chunk("d", 1, 0))
    await chunks.append(chunk("d", 2, 1))
    await chunks.append(chunk("d", 3, 1))

    expect((await chunks.read("d")).map((item) => item.n)).toEqual([2, 3])
    expect(await chunks.count("d")).toBe(4)
  })

  test("finish stores the video and leaves no chunk", async () => {
    await drafts.put(videoDraft("d"))
    await chunks.append(chunk("d", 0))
    await chunks.append(chunk("d", 1))

    expect(await chunks.finish("d", new Blob(["whole-video"], { type: "video/webm" }), 7250)).toBe(true)

    const draft = (await drafts.get("d")) as VideoDraft
    expect(await (draft.video as Blob).text()).toBe("whole-video")
    expect(draft.durationMs).toBe(7250)
    expect(await chunks.count("d")).toBe(0)
  })

  test("finish that fails leaves every chunk", async () => {
    await drafts.put(videoDraft("d"))
    await chunks.append(chunk("d", 0))
    await chunks.append(chunk("d", 1))
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      if (this.name === "media") throw new Error("disk full")
      return put.apply(this, args)
    }
    onTestFinished(() => {
      IDBObjectStore.prototype.put = put
    })

    await expect(chunks.finish("d", new Blob(["whole-video"]), 7250)).rejects.toThrow("disk full")
    IDBObjectStore.prototype.put = put

    expect(await chunks.count("d")).toBe(2)
    const draft = (await drafts.get("d")) as VideoDraft
    expect(draft.video).toBeNull()
    expect(draft.durationMs).toBe(0)
  })

  test("finish on a draft that is gone stores nothing", async () => {
    await chunks.append(chunk("gone", 0))

    expect(await chunks.finish("gone", new Blob(["whole-video"]), 7250)).toBe(false)
    expect(await rows("media")).toEqual([])
    expect(await chunks.count("gone")).toBe(1)
  })

  test("finish on a draft that is not a video stores nothing", async () => {
    const { video: _, ...fields } = videoDraft("s")
    await drafts.put({ ...fields, captureType: "replay", replay: new Blob(["replay-bytes"]), durationMs: 0, recordingStartedAt: 10, frames: [] })
    await chunks.append(chunk("s", 0))

    expect(await chunks.finish("s", new Blob(["whole-video"]), 7250)).toBe(false)
    expect((await rows("media")).map((row) => row.name)).toEqual(["replay"])
    expect(await chunks.count("s")).toBe(1)
  })

  test("clear removes one draft's chunks and nobody else's", async () => {
    await chunks.append(chunk("a", 0))
    await chunks.append(chunk("a", 1))
    await chunks.append(chunk("b", 0))

    await chunks.clear("a")

    expect(await chunks.count("a")).toBe(0)
    expect(await chunks.read("a")).toEqual([])
    expect(await texts(await chunks.read("b"))).toEqual(["b-0"])
  })

  test("deleting the draft removes its chunks", async () => {
    await drafts.put(videoDraft("d"))
    await chunks.append(chunk("d", 0))

    await drafts.delete("d")

    expect(await chunks.count("d")).toBe(0)
  })
})
