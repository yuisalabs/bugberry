import { describe, expect, mock, test } from "bun:test"
import type { ChunkStore, RecordingChunk } from "../../lib/drafts/chunk-store"
import type { OffscreenMessage } from "../../lib/shared/messages"
import type { RecorderHandlers, RecordingDeps } from "../../lib/recording/recorder"
import { createRecorderHandler, micConstraints } from "../../lib/recording/recorder-handler"
import type { StreamDeps } from "../../lib/recording/recording-stream"
import type { ReportDraft } from "../../lib/shared/types"

class FakeTrack {
  stopped = false
  enabled = true
  constructor(readonly kind: "audio" | "video") {}
  stop() {
    this.stopped = true
  }
  addEventListener() {}
}

function fakeStream(...tracks: FakeTrack[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  } as unknown as MediaStream
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** Chunks in memory, as the IndexedDB store keeps them; `finish` stores the video into `drafts`. */
function memoryChunks(drafts: Map<string, ReportDraft>) {
  let rows: RecordingChunk[] = []
  const without = (draftId: string) => {
    rows = rows.filter((row) => row.draftId !== draftId)
  }
  const store = {
    rows: () => rows,
    append: mock(async (chunk: RecordingChunk) => void rows.push(chunk)),
    read: async (draftId: string) => {
      const mine = rows.filter((row) => row.draftId === draftId).sort((a, b) => a.n - b.n)
      const latest = Math.max(...mine.map((row) => row.take))
      return mine.filter((row) => row.take === latest)
    },
    count: async (draftId: string) => rows.filter((row) => row.draftId === draftId).length,
    clear: mock(async (draftId: string) => without(draftId)),
    finish: mock(async (draftId: string, video: Blob, durationMs: number) => {
      const draft = drafts.get(draftId)
      if (draft?.captureType !== "video") return false
      drafts.set(draftId, { ...draft, video, durationMs } as ReportDraft)
      without(draftId)
      return true
    }),
  } satisfies ChunkStore & { rows(): RecordingChunk[] }
  return store
}

function setup(stream: Partial<StreamDeps> = {}) {
  const video = new FakeTrack("video")
  const drafts = new Map<string, ReportDraft>([["d1", { id: "d1", captureType: "video", video: null, durationMs: null } as unknown as ReportDraft]])
  const chunks = memoryChunks(drafts)
  const timers: number[] = []
  const recorders: RecorderHandlers[] = []
  const recording: RecordingDeps = {
    createRecorder: (_stream, _options, handlers) => {
      recorders.push(handlers)
      const recorder = {
        state: "inactive",
        start: () => void (recorder.state = "recording"),
        pause: () => void (recorder.state = "paused"),
        resume: () => void (recorder.state = "recording"),
        stop: () => {
          recorder.state = "inactive"
          handlers.onData(new Blob(["frames"], { type: "video/webm" }))
          handlers.onStop()
        },
      }
      return recorder
    },
    isTypeSupported: () => true,
    fixDuration: async (blob) => blob,
    now: () => 1000,
    setTimer: (_callback, ms) => {
      timers.push(ms)
      return () => {}
    },
  }
  const streamDeps: StreamDeps = {
    tabStream: mock(async () => fakeStream(video)),
    displayStream: mock(async () => fakeStream(video)),
    micStream: mock(async () => {
      throw new Error("no microphone")
    }),
    playBack: () => () => {},
    mixAudio: () => ({ track: new FakeTrack("audio") as unknown as MediaStreamTrack, setMic: () => {}, close: () => {} }),
    compose: (tracks) => fakeStream(...(tracks as unknown as FakeTrack[])),
    ...stream,
  }
  const handler = createRecorderHandler({ chunks, recording, stream: streamDeps, noticeEnded: () => {} })
  /** A chunk from the latest take's recorder. */
  const deliver = async (text: string) => {
    recorders.at(-1)?.onData(new Blob([text], { type: "video/webm" }))
    await tick()
  }
  return { handler, drafts, chunks, video, timers, deliver }
}

const open: OffscreenMessage = {
  type: "bugberry:offscreen-open",
  draftId: "d1",
  capture: { kind: "display", surface: "window", systemAudio: false },
  mic: false,
  micDeviceId: null,
  maxBytes: 1_000_000,
  maxMs: 120_000,
}

test("a chosen microphone is asked for as ideal, so an unplugged one falls back instead of failing", () => {
  expect(micConstraints("abc")).toEqual({ audio: { deviceId: { ideal: "abc" } } })
  expect(micConstraints(null)).toEqual({ audio: true })
})

describe("createRecorderHandler", () => {
  test("stop finishes the draft through the chunk store", async () => {
    const { handler, chunks, deliver } = setup()
    expect(await handler.handle(open)).toMatchObject({ ok: true })
    expect(await handler.handle({ type: "bugberry:offscreen-begin" })).toMatchObject({ ok: true, startedAt: 1000 })
    await deliver("first")
    expect(chunks.rows()).toMatchObject([{ draftId: "d1", n: 0, take: 0, activeMs: 0 }])
    expect(typeof chunks.rows()[0]?.at).toBe("number")
    const stopped = await handler.handle({ type: "bugberry:offscreen-stop" })
    expect(stopped).toEqual({ ok: true, durationMs: 0 })
    expect(chunks.finish).toHaveBeenCalledTimes(1)
    const [draftId, video, durationMs] = chunks.finish.mock.calls[0] ?? []
    expect(draftId).toBe("d1")
    expect(await (video as Blob).text()).toBe("firstframes")
    expect(durationMs).toBe(0)
    expect(chunks.rows()).toEqual([])
  })

  test("restart clears the take's chunks and the next take is numbered one higher", async () => {
    const { handler, chunks, deliver } = setup()
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("take-0")
    expect(await handler.handle({ type: "bugberry:offscreen-restart" })).toEqual({ ok: true })
    expect(chunks.clear).toHaveBeenCalledWith("d1")
    expect(chunks.rows()).toEqual([])
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("take-1")
    expect(chunks.rows()).toMatchObject([{ draftId: "d1", n: 1, take: 1 }])
    await handler.handle({ type: "bugberry:offscreen-stop" })
    expect(await (chunks.finish.mock.calls[0]?.[1] as Blob).text()).toBe("take-1frames")
  })

  test("a take that wrote nothing after a restart whose clear failed holds none of the old take", async () => {
    const { handler, chunks, deliver } = setup()
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("thrown-away")
    chunks.clear.mockImplementationOnce(async () => {
      throw new Error("The transaction was aborted")
    })
    await expect(handler.handle({ type: "bugberry:offscreen-restart" })).rejects.toThrow("The transaction was aborted")
    expect(chunks.rows()).toMatchObject([{ take: 0 }])
    await handler.handle({ type: "bugberry:offscreen-begin" })
    chunks.append.mockImplementation(async () => {
      throw new Error("no room")
    })
    expect(await handler.handle({ type: "bugberry:offscreen-stop" })).toMatchObject({ ok: true })
    expect(await (chunks.finish.mock.calls[0]?.[1] as Blob).text()).toBe("")
  })

  test("discard leaves no chunk", async () => {
    const { handler, chunks, deliver } = setup()
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("dropped")
    expect(await handler.handle({ type: "bugberry:offscreen-discard" })).toEqual({ ok: true })
    expect(chunks.rows()).toEqual([])
  })

  test("a finish that fails answers not ok and keeps the chunks", async () => {
    const { handler, chunks, video, deliver } = setup()
    chunks.finish.mockImplementation(async () => {
      throw new Error("quota exceeded")
    })
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("kept")
    expect(await handler.handle({ type: "bugberry:offscreen-stop" })).toEqual({ ok: false, error: "quota exceeded" })
    expect(chunks.clear).not.toHaveBeenCalled()
    expect(chunks.rows().map((row) => row.n)).toEqual([0, 1])
    expect(video.stopped).toBe(true)
    expect(await handler.handle(open)).toMatchObject({ ok: true })
  })

  test("a draft gone by the stop answers not found and leaves no chunk", async () => {
    const { handler, chunks, drafts, deliver } = setup()
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    await deliver("orphan")
    drafts.delete("d1")
    expect(await handler.handle({ type: "bugberry:offscreen-stop" })).toEqual({ ok: false, error: "Recording draft not found" })
    expect(chunks.clear).toHaveBeenCalledWith("d1")
    expect(chunks.rows()).toEqual([])
  })

  test("the recording's time limit is the one the open asked for", async () => {
    const { handler, timers } = setup()
    await handler.handle(open)
    await handler.handle({ type: "bugberry:offscreen-begin" })
    expect(timers).toEqual([120_000])
  })

  test("a second open while one is running is refused", async () => {
    const { handler } = setup()
    await handler.handle(open)
    expect(await handler.handle(open)).toEqual({ ok: false, error: "Another recording is still running" })
  })

  test("a cancelled picker answers cancelled", async () => {
    const { handler } = setup({
      displayStream: mock(async () => {
        throw new DOMException("", "NotAllowedError")
      }),
    })
    expect(await handler.handle(open)).toEqual({ ok: false, error: "Cancelled", code: "cancelled" })
  })

  test("discard releases the stream and allows a new open", async () => {
    const { handler, video } = setup()
    await handler.handle(open)
    expect(await handler.handle({ type: "bugberry:offscreen-discard" })).toEqual({ ok: true })
    expect(video.stopped).toBe(true)
    expect(await handler.handle(open)).toMatchObject({ ok: true })
  })
})
