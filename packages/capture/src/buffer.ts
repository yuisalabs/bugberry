import type { CaptureEvent } from "./events"
import { BUFFER_MAX_AGE_MS, BUFFER_MAX_EVENTS, MAX_RESOURCE_EVENTS, MAX_SDK_EVENTS } from "./limits"

export interface EventBuffer {
  push(event: CaptureEvent): void
  /** Whether this exact event object is still kept (not dropped for age or count). */
  has(event: CaptureEvent): boolean
  /** Deep copy of the retained events, ordered by `t`. */
  snapshot(): CaptureEvent[]
  clear(): void
  readonly size: number
}

/**
 * Keeps the most recent events in memory only. Events stay mutable after `push` (a network
 * event's response body is filled in once it has been read), so snapshots copy at read time.
 */
export function createEventBuffer(
  options: { maxAgeMs?: number; maxEvents?: number; now?: () => number } = {},
): EventBuffer {
  const maxAgeMs = options.maxAgeMs ?? BUFFER_MAX_AGE_MS
  const maxEvents = options.maxEvents ?? BUFFER_MAX_EVENTS
  const now = options.now ?? Date.now
  let events: CaptureEvent[] = []
  // Kept so a push only scans when a limit is actually crossed.
  let resources = 0
  let sdks = 0
  // A lower bound on the kept `t`; events arrive out of order, and count drops can leave it stale.
  let oldest = Infinity

  const dropAged = (cutoff: number) => {
    // The bound can be stale, and the filter would also drop an event whose `t` is not a number.
    if (events.some((event) => event.t < cutoff)) events = events.filter((event) => event.t >= cutoff)
    resources = 0
    sdks = 0
    oldest = Infinity
    for (const event of events) {
      if (event.kind === "resource") resources++
      else if (event.kind === "sdk") sdks++
      if (event.t < oldest) oldest = event.t
    }
  }

  /** Drops the first pushed event of `kind`; only called while one is kept. */
  const dropOldest = (kind: "resource" | "sdk") => {
    events.splice(events.findIndex((event) => event.kind === kind), 1)
    if (kind === "resource") resources--
    else sdks--
  }

  const prune = () => {
    const cutoff = now() - maxAgeMs
    if (oldest < cutoff) dropAged(cutoff)
    while (resources > MAX_RESOURCE_EVENTS) dropOldest("resource")
    while (sdks > MAX_SDK_EVENTS) dropOldest("sdk")
    // Over the limit, resources go first, then the app's SDK logs; logs, errors and actions only when nothing else is left.
    while (events.length > maxEvents && resources > 0) dropOldest("resource")
    while (events.length > maxEvents && sdks > 0) dropOldest("sdk")
    if (events.length > maxEvents) events.splice(0, events.length - maxEvents)
  }

  return {
    push(event) {
      events.push(event)
      if (event.kind === "resource") resources++
      else if (event.kind === "sdk") sdks++
      if (event.t < oldest) oldest = event.t
      prune()
    },
    has(event) {
      prune()
      return events.includes(event)
    },
    snapshot() {
      prune()
      return structuredClone(events).sort((a, b) => a.t - b.t)
    },
    clear() {
      events = []
      resources = 0
      sdks = 0
      oldest = Infinity
    },
    get size() {
      return events.length
    },
  }
}
