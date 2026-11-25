import { onTestFinished } from "bun:test"
import { IDBObjectStore } from "fake-indexeddb"

// fake-indexeddb's own fields: a connection's database, and the databases a factory holds.
type FactoryInternals = { _databases: Map<string, unknown> }
type ConnectionInternals = { _rawDatabase: unknown }

/** Counts `put` calls on the `media` store of the databases `factory` holds, until the test ends. */
export function countMediaWrites(factory: IDBFactory): { count(): number; reset(): void } {
  const databases = (factory as unknown as FactoryInternals)._databases
  const original = IDBObjectStore.prototype.put
  let count = 0
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
    const database = (this.transaction.db as unknown as ConnectionInternals)._rawDatabase
    if (this.name === "media" && [...databases.values()].includes(database)) count++
    return original.apply(this, args)
  }
  onTestFinished(() => {
    IDBObjectStore.prototype.put = original
  })
  return {
    count: () => count,
    reset: () => {
      count = 0
    },
  }
}
