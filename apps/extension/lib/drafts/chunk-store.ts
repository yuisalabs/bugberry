import type { MediaName, StoredDraft } from "./draft-media"
import { CHUNKS, connectDraftDatabase, DRAFT_DATABASE, DRAFTS, finished, MEDIA, type MediaRow, rowsOf } from "./draft-store"

export interface RecordingChunk {
  draftId: string
  n: number
  /** Which take of the recording it belongs to; a Restart begins the next one. */
  take: number
  /** Recording time when it was written, pauses left out. */
  activeMs: number
  /** Epoch ms when it was written. */
  at: number
  blob: Blob
}

export interface ChunkStore {
  append(chunk: RecordingChunk): Promise<void>
  /** The chunks of the draft's latest take, in order. */
  read(draftId: string): Promise<RecordingChunk[]>
  count(draftId: string): Promise<number>
  clear(draftId: string): Promise<void>
  /** Stores `video` as the draft's video and deletes its chunks, in one transaction. False when the draft is gone or not a video draft. */
  finish(draftId: string, video: Blob, durationMs: number): Promise<boolean>
}

const VIDEO: MediaName = "video"

export function createIndexedDbChunkStore(factory: IDBFactory = indexedDB, databaseName = DRAFT_DATABASE): ChunkStore {
  const db = connectDraftDatabase(factory, databaseName)

  return {
    async append(chunk) {
      const transaction = (await db()).transaction(CHUNKS, "readwrite")
      transaction.objectStore(CHUNKS).put(chunk)
      await finished(transaction)
    },
    async read(draftId) {
      const transaction = (await db()).transaction(CHUNKS, "readonly")
      // Keys are [draftId, n], so the rows already come in order.
      const rows = transaction.objectStore(CHUNKS).getAll(rowsOf(draftId))
      await finished(transaction)
      const chunks = rows.result as RecordingChunk[]
      const latest = Math.max(...chunks.map((chunk) => chunk.take))
      return chunks.filter((chunk) => chunk.take === latest)
    },
    async count(draftId) {
      const transaction = (await db()).transaction(CHUNKS, "readonly")
      const counted = transaction.objectStore(CHUNKS).count(rowsOf(draftId))
      await finished(transaction)
      return counted.result
    },
    async clear(draftId) {
      const transaction = (await db()).transaction(CHUNKS, "readwrite")
      transaction.objectStore(CHUNKS).delete(rowsOf(draftId))
      await finished(transaction)
    },
    async finish(draftId, video, durationMs) {
      const transaction = (await db()).transaction([DRAFTS, MEDIA, CHUNKS], "readwrite")
      const lookup = transaction.objectStore(DRAFTS).get(draftId)
      let stored = false
      let failure: unknown
      lookup.onsuccess = () => {
        const record = lookup.result as StoredDraft | undefined
        if (record?.captureType !== "video") return
        try {
          transaction.objectStore(MEDIA).put({ draftId, name: VIDEO, blob: video } satisfies MediaRow)
          transaction.objectStore(DRAFTS).put({ ...record, durationMs })
          transaction.objectStore(CHUNKS).delete(rowsOf(draftId))
          stored = true
        } catch (error) {
          failure = error
          transaction.abort()
        }
      }
      try {
        await finished(transaction)
      } catch (error) {
        // A manual abort leaves `transaction.error` null; the thrown error is the one worth reporting.
        throw failure ?? error
      }
      return stored
    },
  }
}
