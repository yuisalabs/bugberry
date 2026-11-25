import type { Shape } from "../annotate/annotations"
import type { ReportDraft } from "../shared/types"
import { joinDraft, MEDIA_NAMES, type MediaName, splitDraft, type StoredDraft } from "./draft-media"

export interface DraftStore {
  put(draft: ReportDraft): Promise<void>
  get(id: string): Promise<ReportDraft | null>
  list(): Promise<ReportDraft[]>
  delete(id: string): Promise<void>
}

export const DRAFT_DATABASE_VERSION = 2

export const DRAFTS = "drafts"
/** One Blob per row, so a field write never copies a draft's video. */
export const MEDIA = "media"
/** A recording's pieces as they are made, until Stop joins them into the draft's video. */
export const CHUNKS = "chunks"

export interface MediaRow {
  draftId: string
  name: MediaName
  blob: Blob
}

/** The rows of one draft in `media` or `chunks`, whose keys start with its id. */
export const rowsOf = (id: string) => IDBKeyRange.bound([id], [id, []])

/**
 * Version 1 kept each draft's Blobs in its record. Any error aborts the upgrade, which leaves version 1 as it was
 * and fails the open.
 */
function moveMediaOut(upgrade: IDBTransaction) {
  const media = upgrade.objectStore(MEDIA)
  const walk = upgrade.objectStore(DRAFTS).openCursor()
  walk.onsuccess = () => {
    const cursor = walk.result
    if (!cursor) return
    const { record, media: blobs } = splitDraft(cursor.value as ReportDraft)
    for (const [name, blob] of Object.entries(blobs)) media.put({ draftId: record.id, name, blob })
    cursor.update(record)
    cursor.continue()
  }
}

function openDatabase(factory: IDBFactory, name: string, version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version)
    request.onupgradeneeded = (event) => {
      const database = request.result
      if (!database.objectStoreNames.contains(DRAFTS)) database.createObjectStore(DRAFTS, { keyPath: "id" })
      if (!database.objectStoreNames.contains(MEDIA)) database.createObjectStore(MEDIA, { keyPath: ["draftId", "name"] })
      if (!database.objectStoreNames.contains(CHUNKS)) database.createObjectStore(CHUNKS, { keyPath: ["draftId", "n"] })
      if (event.oldVersion === 1) moveMediaOut(request.transaction as IDBTransaction)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = (event) => reject((event.target as IDBRequest).error ?? transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

export const DRAFT_DATABASE = "bugberry"
/** The database's name before the rename; its drafts move over the first time the store opens. */
export const LEGACY_DRAFT_DATABASE = "fdebag"

async function databaseExists(factory: IDBFactory, name: string): Promise<boolean> {
  // Opening a database that isn't there would create it, so ask for the list where the browser has one.
  if (typeof factory.databases !== "function") return true
  return (await factory.databases()).some((info) => info.name === name)
}

/**
 * Moves the drafts of the database's old name into `database`, then deletes the old one. A draft already in the
 * new database stays as it is, so running twice (two extension pages opening at once) changes nothing.
 */
async function moveLegacyDrafts(
  factory: IDBFactory,
  database: IDBDatabase,
  put: (database: IDBDatabase, draft: ReportDraft) => Promise<void>,
): Promise<void> {
  if (!(await databaseExists(factory, LEGACY_DRAFT_DATABASE))) return
  const legacy = await openDatabase(factory, LEGACY_DRAFT_DATABASE, 1)
  try {
    const reading = legacy.transaction(DRAFTS, "readonly")
    const drafts = reading.objectStore(DRAFTS).getAll()
    await finished(reading)
    const listing = database.transaction(DRAFTS, "readonly")
    const keys = listing.objectStore(DRAFTS).getAllKeys()
    await finished(listing)
    const kept = new Set(keys.result)
    for (const draft of drafts.result as ReportDraft[]) {
      if (!kept.has(draft.id)) await put(database, draft)
    }
  } finally {
    legacy.close()
  }
  // Only once every draft is safe in the new database.
  factory.deleteDatabase(LEGACY_DRAFT_DATABASE)
}

/**
 * Opens the drafts database on first call and hands back the same connection after. A failed open is forgotten,
 * so the next call tries again.
 */
export function connectDraftDatabase(
  factory: IDBFactory,
  databaseName: string,
  prepare: (database: IDBDatabase) => Promise<void> = async () => {},
): () => Promise<IDBDatabase> {
  let database: Promise<IDBDatabase> | null = null
  return () => {
    if (database) return database
    const opening = openDatabase(factory, databaseName, DRAFT_DATABASE_VERSION).then(async (opened) => {
      // Another page's upgrade waits until every connection closes; the next call here opens again.
      opened.onversionchange = () => {
        opened.close()
        if (database === opening) database = null
      }
      await prepare(opened)
      return opened
    })
    opening.catch(() => {
      if (database === opening) database = null
    })
    database = opening
    return opening
  }
}

/** Drafts live in the extension's own IndexedDB, shared by the background worker and extension pages. */
export function createIndexedDbDraftStore(factory: IDBFactory = indexedDB, databaseName = DRAFT_DATABASE): DraftStore {
  // A Blob is left unwritten only while it is the one this instance last wrote or handed out for that draft and
  // name. Generations come from one counter, so a key dropped by `delete` never matches an older Blob again.
  const seen = new WeakMap<Blob, { key: string; generation: number }>()
  const generations = new Map<string, number>()
  let clock = 0
  const keyOf = (draftId: string, name: MediaName) => `${draftId}\u0000${name}`
  const bump = (key: string) => {
    generations.set(key, ++clock)
    return clock
  }
  const remember = (row: MediaRow) => {
    const key = keyOf(row.draftId, row.name)
    seen.set(row.blob, { key, generation: generations.get(key) ?? bump(key) })
  }

  /** Puts the draft together from its record and its rows; null when it can't be, as if it weren't there. */
  const hand = (record: StoredDraft, rows: MediaRow[]): ReportDraft | null => {
    const media: Partial<Record<MediaName, Blob>> = {}
    for (const row of rows) media[row.name] = row.blob
    const draft = joinDraft(record, media)
    if (draft) rows.forEach(remember)
    return draft
  }

  const putDraft = async (database: IDBDatabase, draft: ReportDraft) => {
    const { record, media } = splitDraft(draft)
    const transaction = database.transaction([DRAFTS, MEDIA], "readwrite")
    const rows = transaction.objectStore(MEDIA)
    transaction.objectStore(DRAFTS).put(record)
    const written: Array<[string, Blob]> = []
    const emptied: string[] = []
    for (const name of MEDIA_NAMES) {
      const key = keyOf(draft.id, name)
      const blob = media[name]
      if (!blob) {
        rows.delete([draft.id, name])
        emptied.push(key)
        continue
      }
      const row = { draftId: draft.id, name, blob } satisfies MediaRow
      const last = seen.get(blob)
      if (last?.key === key && last.generation === generations.get(key)) {
        // Another page may have deleted the draft since; without its row the record would never be listed again.
        const present = rows.getKey([draft.id, name])
        present.onsuccess = () => {
          if (present.result !== undefined) return
          rows.put(row)
          written.push([key, blob])
        }
        continue
      }
      rows.put(row)
      written.push([key, blob])
    }
    await finished(transaction)
    // Counted once the writes are safe, so a failed put leaves nothing marked as written.
    for (const key of emptied) if (generations.has(key)) bump(key)
    for (const [key, blob] of written) seen.set(blob, { key, generation: bump(key) })
  }

  const db = connectDraftDatabase(factory, databaseName, async (opened) => {
    if (databaseName === DRAFT_DATABASE) {
      // Losing an old draft is worse than keeping a copy, so a failed move only waits for the next open.
      await moveLegacyDrafts(factory, opened, putDraft).catch(() => {})
    }
  })

  return {
    async put(draft) {
      await putDraft(await db(), draft)
    },
    async get(id) {
      const transaction = (await db()).transaction([DRAFTS, MEDIA], "readonly")
      const record = transaction.objectStore(DRAFTS).get(id)
      const rows = transaction.objectStore(MEDIA).getAll(rowsOf(id))
      await finished(transaction)
      const stored = record.result as StoredDraft | undefined
      return stored ? hand(stored, rows.result as MediaRow[]) : null
    },
    async list() {
      const transaction = (await db()).transaction([DRAFTS, MEDIA], "readonly")
      const records = transaction.objectStore(DRAFTS).getAll()
      const rows = transaction.objectStore(MEDIA).getAll()
      await finished(transaction)
      const byDraft = new Map<string, MediaRow[]>()
      for (const row of rows.result as MediaRow[]) {
        const group = byDraft.get(row.draftId)
        if (group) group.push(row)
        else byDraft.set(row.draftId, [row])
      }
      const drafts: ReportDraft[] = []
      for (const record of records.result as StoredDraft[]) {
        const draft = hand(record, byDraft.get(record.id) ?? [])
        if (draft) drafts.push(draft)
      }
      return drafts.sort((a, b) => b.createdAt - a.createdAt)
    },
    async delete(id) {
      const transaction = (await db()).transaction([DRAFTS, MEDIA, CHUNKS], "readwrite")
      transaction.objectStore(DRAFTS).delete(id)
      transaction.objectStore(MEDIA).delete(rowsOf(id))
      transaction.objectStore(CHUNKS).delete(rowsOf(id))
      await finished(transaction)
      for (const name of MEDIA_NAMES) generations.delete(keyOf(id, name))
    },
  }
}

export async function saveAnnotations(store: DraftStore, draftId: string, annotations: Shape[]): Promise<void> {
  const draft = await store.get(draftId)
  if (draft?.captureType === "screenshot") await store.put({ ...draft, annotations })
}
