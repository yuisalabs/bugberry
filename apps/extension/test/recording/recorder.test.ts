import { describe, expect, test } from "bun:test"
import {
  AUDIO_BITS_PER_SECOND,
  type ChunkSink,
  MAX_RECORDING_MS,
  pickMimeType,
  type RecorderHandlers,
  type RecordingDeps,
  type RecordingEndReason,
  startRecording,
  VIDEO_BITS_PER_SECOND,
} from "../../lib/recording/recorder"

class FakeTrack {
  stopped = false
  private listeners: Array<() => void> = []
  stop() {
    this.stopped = true
  }
  addEventListener(_type: "ended", listener: () => void) {
    this.listeners.push(listener)
  }
  end() {
    for (const listener of this.listeners) listener()
  }
}

class FakeRecorder {
  state: "inactive" | "recording" | "paused" = "inactive"
  timeslice: number | undefined
  stopCalls = 0
  constructor(
    readonly options: { mimeType: string; videoBitsPerSecond: number; audioBitsPerSecond: number; videoKeyFrameIntervalDuration?: number },
    readonly handlers: RecorderHandlers,
  ) {}
  start(timeslice?: number) {
    this.state = "recording"
    this.timeslice = timeslice
    this.handlers.onData(new Blob(["chunk-1"]))
    this.handlers.onData(new Blob([]))
  }
  pause() {
    if (this.state === "recording") this.state = "paused"
  }
  resume() {
    if (this.state === "paused") this.state = "recording"
  }
  stop() {
    this.stopCalls += 1
    this.state = "inactive"
    this.handlers.onData(new Blob(["chunk-2"]))
    this.handlers.onStop()
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(overrides: Partial<RecordingDeps> = {}, maxBytes = 1_000_000_000, maxMs = MAX_RECORDING_MS, sinkOverrides: Partial<ChunkSink> = {}) {
  const track = new FakeTrack()
  const writes: Array<{ text: string; activeMs: number }> = []
  const written: Blob[] = []
  const sink: ChunkSink = {
    write: async (blob, activeMs) => {
      written.push(blob)
      writes.push({ text: await blob.text(), activeMs })
    },
    collect: async () => written,
    discard: async () => {},
    ...sinkOverrides,
  }
  const recorders: FakeRecorder[] = []
  const ended: RecordingEndReason[] = []
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = []
  let clock = 1000
  const deps: RecordingDeps = {
    createRecorder: (_stream, options, handlers) => {
      const recorder = new FakeRecorder(options, handlers)
      recorders.push(recorder)
      return recorder
    },
    isTypeSupported: (type) => type === "video/webm;codecs=vp9",
    fixDuration: async (video) => new Blob([await video.text(), "+duration"], { type: "video/webm" }),
    now: () => clock,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    ...overrides,
  }
  const start = () => startRecording({ getTracks: () => [track] }, deps, (reason) => ended.push(reason), { maxBytes, maxMs, sink })
  return { track, recorders, ended, timers, deps, start, writes, advance: (ms: number) => (clock += ms) }
}

describe("pickMimeType", () => {
  test("prefers VP9, then VP8, then plain WebM", () => {
    expect(pickMimeType(() => true)).toBe("video/webm;codecs=vp9")
    expect(pickMimeType((type) => type !== "video/webm;codecs=vp9")).toBe("video/webm;codecs=vp8")
    expect(pickMimeType(() => false)).toBe("video/webm")
  })

  test("with sound the audio codec is named too: Firefox refuses to record audio into a video-only type", () => {
    const firefox = (type: string) => !type.includes("vp9")
    expect(pickMimeType(firefox, true)).toBe("video/webm;codecs=vp8,opus")
    expect(pickMimeType(() => true, true)).toBe("video/webm;codecs=vp9,opus")
    expect(pickMimeType(() => false, true)).toBe("video/webm")
  })
})

test("a stream with an audio track records with an audio codec", () => {
  const s = setup({ isTypeSupported: (type) => !type.includes("vp9") })
  const audio = Object.assign(new FakeTrack(), { kind: "audio" })
  const sink: ChunkSink = { write: async () => {}, collect: async () => [], discard: async () => {} }
  startRecording({ getTracks: () => [s.track, audio] }, s.deps, () => {}, { maxBytes: 1_000_000, maxMs: MAX_RECORDING_MS, sink })
  expect(s.recorders[0]?.options.mimeType).toBe("video/webm;codecs=vp8,opus")
})

describe("startRecording", () => {
  test("records at the capped bitrate and returns the whole video with its duration written in", async () => {
    const s = setup()
    const recording = s.start()
    expect(recording.startedAt).toBe(1000)
    expect(s.recorders[0]?.options).toEqual({
      mimeType: "video/webm;codecs=vp9",
      videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
      audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      // A keyframe every second, so the review's player and Trim strip seek fast.
      videoKeyFrameIntervalDuration: 1000,
    })
    expect(VIDEO_BITS_PER_SECOND).toBe(1_500_000)
    expect(AUDIO_BITS_PER_SECOND).toBe(128_000)
    expect(s.recorders[0]?.timeslice).toBe(1000)
    s.advance(12_345)
    const result = await recording.stop()
    expect(result.durationMs).toBe(12_345)
    expect(await result.video.text()).toBe("chunk-1chunk-2+duration")
    expect(result.video.type).toBe("video/webm")
    expect(s.track.stopped).toBe(true)
    expect(s.timers[0]?.cancelled).toBe(true)
  })

  test("stopping twice gives the same result and stops the recorder once", async () => {
    const s = setup()
    const recording = s.start()
    const [first, second] = await Promise.all([recording.stop(), recording.stop()])
    expect(first).toBe(second)
    expect(s.recorders[0]?.stopCalls).toBe(1)
  })

  test("the time limit ends the recording once, even if the tab closes too", () => {
    const s = setup()
    s.start()
    expect(s.timers[0]?.ms).toBe(MAX_RECORDING_MS)
    expect(MAX_RECORDING_MS).toBe(20 * 60 * 1000)
    s.timers[0]?.callback()
    s.track.end()
    s.timers[0]?.callback()
    expect(s.ended).toEqual(["max-duration"])
  })

  test("the recording ends once its video reaches the byte budget", () => {
    const s = setup({}, 3000)
    s.start()
    const recorder = s.recorders[0] as FakeRecorder
    recorder.handlers.onData(new Blob(["x".repeat(1000)]))
    recorder.handlers.onData(new Blob(["x".repeat(1000)]))
    expect(s.ended).toEqual([])
    recorder.handlers.onData(new Blob(["x".repeat(1500)]))
    recorder.handlers.onData(new Blob(["x".repeat(1500)]))
    expect(s.ended).toEqual(["size-limit"])
  })

  test("a closed tab ends the recording", () => {
    const s = setup()
    s.start()
    s.track.end()
    expect(s.ended).toEqual(["source-ended"])
  })

  test("a recorder error ends the recording", () => {
    const s = setup()
    s.start()
    s.recorders[0]?.handlers.onError()
    expect(s.ended).toEqual(["error"])
  })

  test("when the duration fix fails, the raw recording is kept", async () => {
    const s = setup({
      fixDuration: async () => {
        throw new Error("bad ebml")
      },
    })
    const result = await s.start().stop()
    expect(await result.video.text()).toBe("chunk-1chunk-2")
  })
})

describe("pause, resume and cancel", () => {
  test("paused time is not part of the video", async () => {
    const s = setup()
    const recording = s.start()
    s.advance(10_000)
    recording.pause()
    s.advance(60_000)
    recording.resume()
    s.advance(5_000)
    expect((await recording.stop()).durationMs).toBe(15_000)
  })

  test("a shorter time limit given at the start ends the recording there", () => {
    const s = setup({}, undefined, 120_000)
    s.start()
    expect(s.timers[0]?.ms).toBe(120_000)
    s.timers[0]?.callback()
    expect(s.ended).toEqual(["max-duration"])
  })

  test("a given time limit counts recording time only, across a pause", () => {
    const s = setup({}, undefined, 120_000)
    const recording = s.start()
    s.advance(50_000)
    recording.pause()
    s.advance(30_000)
    recording.resume()
    expect(s.timers[1]?.ms).toBe(70_000)
  })

  test("the time limit counts recording time only", () => {
    const s = setup()
    const recording = s.start()
    s.advance(10_000)
    recording.pause()
    expect(s.timers[0]?.cancelled).toBe(true)
    s.advance(60_000)
    recording.resume()
    expect(s.timers[1]?.ms).toBe(MAX_RECORDING_MS - 10_000)
    expect(s.timers[1]?.cancelled).toBe(false)
  })

  test("pausing twice, or resuming a running recording, changes nothing", () => {
    const s = setup()
    const recording = s.start()
    recording.resume()
    expect(s.timers).toHaveLength(1)
    recording.pause()
    recording.pause()
    expect(s.recorders[0]?.state).toBe("paused")
    recording.resume()
    recording.resume()
    expect(s.timers).toHaveLength(2)
    expect(s.recorders[0]?.state).toBe("recording")
  })

  test("cancel drops the take but leaves the stream running for the next one", async () => {
    const s = setup()
    const recording = s.start()
    await recording.cancel()
    expect(s.recorders[0]?.state).toBe("inactive")
    expect(s.track.stopped).toBe(false)
    s.track.end()
    s.timers[0]?.callback()
    expect(s.ended).toEqual([])
  })
})

describe("chunks go to the sink as they come", () => {
  test("each chunk goes to the sink with the recording time so far", async () => {
    const s = setup()
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    s.advance(1000)
    recorder.handlers.onData(new Blob(["a"]))
    recording.pause()
    s.advance(2000)
    recording.resume()
    s.advance(1000)
    recorder.handlers.onData(new Blob(["b"]))
    s.advance(1000)
    recorder.handlers.onData(new Blob(["c"]))
    await recording.stop()
    expect(s.writes).toEqual([
      { text: "chunk-1", activeMs: 0 },
      { text: "a", activeMs: 1000 },
      { text: "b", activeMs: 2000 },
      { text: "c", activeMs: 3000 },
      { text: "chunk-2", activeMs: 3000 },
    ])
  })

  test("chunks are written one after another, in order", async () => {
    const first = Promise.withResolvers<void>()
    const order: string[] = []
    let running = 0
    let most = 0
    const s = setup({}, undefined, undefined, {
      write: async (blob) => {
        running += 1
        most = Math.max(most, running)
        const text = await blob.text()
        if (text === "chunk-1") await first.promise
        order.push(text)
        running -= 1
      },
    })
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    recorder.handlers.onData(new Blob(["a"]))
    recorder.handlers.onData(new Blob(["b"]))
    await tick()
    expect(order).toEqual([])
    first.resolve()
    await recording.stop()
    expect(order).toEqual(["chunk-1", "a", "b", "chunk-2"])
    expect(most).toBe(1)
  })

  test("stop waits for the last write, then joins what the sink holds", async () => {
    const last = Promise.withResolvers<void>()
    const log: string[] = []
    const s = setup({}, undefined, undefined, {
      write: async (blob) => {
        const text = await blob.text()
        if (text === "chunk-2") await last.promise
        log.push(`wrote ${text}`)
      },
      collect: async () => {
        log.push("collect")
        return [new Blob(["from-sink"])]
      },
    })
    const stopping = s.start().stop()
    await tick()
    expect(log).toEqual(["wrote chunk-1"])
    last.resolve()
    const { video } = await stopping
    expect(log).toEqual(["wrote chunk-1", "wrote chunk-2", "collect"])
    expect(await video.text()).toBe("from-sink+duration")
  })

  test("stop asked twice joins once", async () => {
    let collected = 0
    const s = setup({}, undefined, undefined, {
      collect: async () => {
        collected += 1
        return []
      },
    })
    const recording = s.start()
    const first = recording.stop()
    expect(recording.stop()).toBe(first)
    await first
    expect(collected).toBe(1)
  })

  test("cancel discards, and a chunk that arrives after it is not written", async () => {
    const pending = Promise.withResolvers<void>()
    const log: string[] = []
    const s = setup({}, undefined, undefined, {
      write: async (blob) => {
        const text = await blob.text()
        log.push(`write ${text}`)
        await pending.promise
        log.push(`wrote ${text}`)
      },
      discard: async () => void log.push("discard"),
    })
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    await tick()
    const cancelling = recording.cancel()
    recorder.handlers.onData(new Blob(["late"]))
    await tick()
    expect(log).toEqual(["write chunk-1"])
    pending.resolve()
    await cancelling
    // chunk-2, which the recorder hands over as it stops, belongs to the dropped take too.
    expect(log).toEqual(["write chunk-1", "wrote chunk-1", "discard"])
  })

  test("a write that fails ends the recording as an error, once", async () => {
    const written: Blob[] = []
    const attempted: string[] = []
    const s = setup({}, undefined, undefined, {
      write: async (blob) => {
        const text = await blob.text()
        attempted.push(text)
        if (text === "a") throw new Error("quota")
        written.push(blob)
      },
      collect: async () => written,
    })
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    recorder.handlers.onData(new Blob(["a"]))
    recorder.handlers.onData(new Blob(["b"]))
    await tick()
    expect(s.ended).toEqual(["error"])
    const { video } = await recording.stop()
    expect(attempted).toEqual(["chunk-1", "a"])
    expect(s.ended).toEqual(["error"])
    expect(await video.text()).toBe("chunk-1+duration")
  })

  test("the size limit counts bytes handed over, not bytes stored", () => {
    const s = setup({}, 3000, undefined, { write: () => new Promise(() => {}) })
    s.start()
    const recorder = s.recorders[0] as FakeRecorder
    recorder.handlers.onData(new Blob(["x".repeat(1500)]))
    recorder.handlers.onData(new Blob(["x".repeat(1500)]))
    expect(s.ended).toEqual(["size-limit"])
  })

  test("nothing is written while paused", async () => {
    const s = setup()
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    s.advance(1000)
    await tick()
    recording.pause()
    recorder.handlers.onData(new Blob(["held"]))
    s.advance(5000)
    await tick()
    expect(s.writes.map((write) => write.text)).toEqual(["chunk-1"])
    recording.resume()
    await recording.stop()
  })

  test("a chunk delivered while paused is written at resume, before later ones", async () => {
    const s = setup()
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    s.advance(1000)
    recording.pause()
    recorder.handlers.onData(new Blob(["held"]))
    s.advance(5000)
    recording.resume()
    await tick()
    expect(s.writes).toEqual([
      { text: "chunk-1", activeMs: 0 },
      { text: "held", activeMs: 1000 },
    ])
    s.advance(1000)
    recorder.handlers.onData(new Blob(["after"]))
    await recording.stop()
    expect(s.writes.map((write) => write.text)).toEqual(["chunk-1", "held", "after", "chunk-2"])
  })

  test("stopped while paused, the held chunk is written before the last one", async () => {
    const s = setup()
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    s.advance(1000)
    recording.pause()
    recorder.handlers.onData(new Blob(["held"]))
    const { video } = await recording.stop()
    expect(s.writes).toEqual([
      { text: "chunk-1", activeMs: 0 },
      { text: "held", activeMs: 1000 },
      { text: "chunk-2", activeMs: 1000 },
    ])
    expect(await video.text()).toBe("chunk-1heldchunk-2+duration")
  })

  test("cancelled while paused, the held chunk is dropped with the take", async () => {
    const s = setup()
    const recording = s.start()
    const recorder = s.recorders[0] as FakeRecorder
    await tick()
    recording.pause()
    recorder.handlers.onData(new Blob(["held"]))
    await recording.cancel()
    expect(s.writes.map((write) => write.text)).toEqual(["chunk-1"])
  })
})
