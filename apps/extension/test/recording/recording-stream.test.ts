import { describe, expect, mock, test } from "bun:test"
import { type MixContext, mixSound, openRecordingStream, type StreamDeps } from "../../lib/recording/recording-stream"

class FakeTrack {
  stopped = false
  enabled = true
  constructor(
    readonly kind: "audio" | "video",
    readonly id: string,
  ) {}
  stop() {
    this.stopped = true
  }
}

function fakeStream(...tracks: FakeTrack[]) {
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  } as unknown as MediaStream & { tracks: FakeTrack[] }
}

function setup(overrides: Partial<StreamDeps> = {}) {
  const tabVideo = new FakeTrack("video", "tab-video")
  const tabAudio = new FakeTrack("audio", "tab-audio")
  const screenVideo = new FakeTrack("video", "screen-video")
  const systemAudio = new FakeTrack("audio", "system-audio")
  const micAudio = new FakeTrack("audio", "mic")
  const mixed = new FakeTrack("audio", "mixed")
  const closeMix = mock()
  const stopPlayback = mock()
  /** Every setMic the mix was given, in order. */
  const micOn: boolean[] = []
  const deps = {
    tabStream: mock(async () => fakeStream(tabVideo, tabAudio)),
    displayStream: mock(async (_surface: "monitor" | "window", withAudio: boolean) =>
      withAudio ? fakeStream(screenVideo, systemAudio) : fakeStream(screenVideo),
    ),
    micStream: mock(async () => fakeStream(micAudio)),
    playBack: mock(() => stopPlayback),
    mixAudio: mock((_streams: MediaStream[], _mic: MediaStream | null) => ({
      track: mixed as unknown as MediaStreamTrack,
      setMic: (on: boolean) => void micOn.push(on),
      close: closeMix,
    })),
    compose: mock((tracks: MediaStreamTrack[]) => fakeStream(...(tracks as unknown as FakeTrack[]))),
    ...overrides,
  }
  return { deps, tabVideo, tabAudio, screenVideo, systemAudio, micAudio, mixed, closeMix, stopPlayback, micOn }
}

const idsOf = (stream: MediaStream) => stream.getTracks().map((track) => track.id)

describe("openRecordingStream", () => {
  test("a tab keeps its sound, mixed with the microphone, and the reporter still hears the tab", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "tab", streamId: "s1" }, true, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    expect(s.deps.tabStream).toHaveBeenCalledWith("s1")
    expect(s.deps.playBack).toHaveBeenCalledTimes(1)
    const [mixedFrom, mic] = (s.deps.mixAudio as ReturnType<typeof mock>).mock.calls[0] as [Array<MediaStream & { tracks: FakeTrack[] }>, MediaStream & { tracks: FakeTrack[] }]
    expect(mixedFrom.map((stream) => stream.tracks.map((track) => track.id))).toEqual([["tab-video", "tab-audio"]])
    expect(mic.tracks.map((track) => track.id)).toEqual(["mic"])
    expect(idsOf(opened.stream)).toEqual(["tab-video", "mixed"])
    expect(opened.micOn).toBe(true)
  })

  test("a screen with system audio and the microphone", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "display", surface: "monitor", systemAudio: true }, true, s.deps)
    expect(s.deps.displayStream).toHaveBeenCalledWith("monitor", true)
    expect(opened).toMatchObject({ kind: "ok", micOn: true })
    expect(s.deps.playBack).not.toHaveBeenCalled()
  })

  test("a cancelled share picker is not an error", async () => {
    const s = setup({
      displayStream: mock(async () => {
        throw new DOMException("Permission denied", "NotAllowedError")
      }),
    })
    expect(await openRecordingStream({ kind: "display", surface: "window", systemAudio: false }, true, s.deps)).toEqual({
      kind: "cancelled",
    })
    expect(s.deps.micStream).not.toHaveBeenCalled()
  })

  test("a blocked or busy microphone records without it", async () => {
    const s = setup({
      micStream: mock(async () => {
        throw new DOMException("Permission denied", "NotAllowedError")
      }),
    })
    const opened = await openRecordingStream({ kind: "tab", streamId: "s1" }, true, s.deps)
    expect(opened).toMatchObject({ kind: "ok", micOn: false })
  })

  test("the chosen microphone is asked for by id", async () => {
    const s = setup()
    await openRecordingStream({ kind: "tab", streamId: "s1" }, true, s.deps, "abc")
    expect(s.deps.micStream).toHaveBeenCalledWith("abc")
    const t = setup()
    await openRecordingStream({ kind: "tab", streamId: "s1" }, true, t.deps)
    expect(t.deps.micStream).toHaveBeenCalledWith(null)
  })

  test("a chosen microphone that fails still records", async () => {
    const s = setup({
      micStream: mock(async () => {
        throw new DOMException("Requested device not found", "NotFoundError")
      }),
    })
    const opened = await openRecordingStream({ kind: "tab", streamId: "s1" }, true, s.deps, "gone")
    expect(opened).toMatchObject({ kind: "ok", micAvailable: false })
  })

  test("with no sound at all the stream is the video alone", async () => {
    const s = setup({
      micStream: mock(async () => {
        throw new DOMException("Requested device not found", "NotFoundError")
      }),
    })
    const opened = await openRecordingStream({ kind: "display", surface: "window", systemAudio: false }, false, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    expect(s.deps.mixAudio).not.toHaveBeenCalled()
    expect(idsOf(opened.stream)).toEqual(["screen-video"])
    expect(opened).toMatchObject({ micOn: false, micAvailable: false })
    expect(opened.setMic(true)).toBe(false)
  })

  test("a microphone that may be used is opened silenced in the mix, so it can be turned on mid-recording", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "tab", streamId: "s1" }, false, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    expect(s.deps.micStream).toHaveBeenCalledTimes(1)
    expect(opened).toMatchObject({ micOn: false, micAvailable: true })
    expect(s.micOn).toEqual([false])
    expect(opened.setMic(true)).toBe(true)
    expect(opened.setMic(false)).toBe(false)
    expect(s.micOn).toEqual([false, true, false])
  })

  test("the microphone's track stays enabled while off: Firefox holds back the first 10 s of chunks for a disabled one", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "display", surface: "window", systemAudio: false }, false, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    expect(s.micAudio.enabled).toBe(true)
    opened.setMic(true)
    opened.setMic(false)
    expect(s.micAudio.enabled).toBe(true)
  })

  test("a screen without sound still mixes the microphone, apart from the other sounds", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "display", surface: "window", systemAudio: false }, true, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    const [streams, mic] = (s.deps.mixAudio as ReturnType<typeof mock>).mock.calls[0] as [Array<MediaStream & { tracks: FakeTrack[] }>, (MediaStream & { tracks: FakeTrack[] }) | null]
    expect(streams).toEqual([])
    expect(mic?.tracks.map((track) => track.id)).toEqual(["mic"])
    expect(idsOf(opened.stream)).toEqual(["screen-video", "mixed"])
    expect(s.micOn).toEqual([true])
  })

  test("release stops every source and the mixer", async () => {
    const s = setup()
    const opened = await openRecordingStream({ kind: "tab", streamId: "s1" }, true, s.deps)
    if (opened.kind !== "ok") throw new Error("expected a stream")
    opened.release()
    expect([s.tabVideo, s.tabAudio, s.micAudio].every((track) => track.stopped)).toBe(true)
    expect(s.closeMix).toHaveBeenCalledTimes(1)
    expect(s.stopPlayback).toHaveBeenCalledTimes(1)
  })
})

/** A Web Audio graph that only keeps its wiring and gains, to work out how loud each source arrives at the destination. */
class FakeNode {
  readonly outputs: FakeNode[] = []
  readonly gain = { value: 1 }
  readonly offset = { value: 1 }
  started = false
  constructor(
    readonly kind: "source" | "gain" | "destination" | "constant",
    readonly from: MediaStream | null = null,
  ) {}
  connect(node: FakeNode) {
    this.outputs.push(node)
    return node
  }
}

function fakeContext() {
  const nodes: FakeNode[] = []
  const add = (node: FakeNode) => {
    nodes.push(node)
    return node
  }
  const mixed = new FakeTrack("audio", "mixed")
  const close = mock(async () => {})
  const context = {
    createMediaStreamSource: (stream: MediaStream) => add(new FakeNode("source", stream)),
    createGain: () => add(new FakeNode("gain")),
    createConstantSource: () => Object.assign(add(new FakeNode("constant")), { start: function (this: FakeNode) { this.started = true } }),
    createMediaStreamDestination: () => Object.assign(add(new FakeNode("destination")), { stream: fakeStream(mixed) }),
    close,
  }
  /** How loud `stream` arrives at the destination: the sum over every path of the gains along it (0 = silent). */
  const loudness = (stream: MediaStream) => {
    const through = (node: FakeNode): number =>
      node.kind === "destination" ? 1 : node.outputs.reduce((sum, next) => sum + (node.kind === "gain" ? node.gain.value : 1) * through(next), 0)
    return nodes.filter((node) => node.from === stream).reduce((sum, node) => sum + through(node), 0)
  }
  /** Whether `stream` is wired to the destination at all, whatever the gains. */
  const wired = (stream: MediaStream) => {
    const reaches = (node: FakeNode): boolean => node.kind === "destination" || node.outputs.some(reaches)
    return nodes.some((node) => node.from === stream && reaches(node))
  }
  const reaches = (node: FakeNode): boolean => node.kind === "destination" || node.outputs.some(reaches)
  /** The constant sources playing into the destination, by their offset. */
  const constants = () => nodes.filter((node) => node.kind === "constant" && node.started && reaches(node)).map((node) => node.offset.value)
  return { context: context as unknown as MixContext, loudness, wired, constants, mixed, close }
}

describe("mixSound", () => {
  test("nothing of the microphone reaches the recording until it is turned on, and again after it is turned off", () => {
    const f = fakeContext()
    const tab = fakeStream(new FakeTrack("audio", "tab-audio"))
    const mic = fakeStream(new FakeTrack("audio", "mic"))
    const mix = mixSound(f.context, [tab], mic)
    expect(f.wired(mic)).toBe(true)
    expect(f.loudness(mic)).toBe(0)
    expect(f.loudness(tab)).toBe(1)
    mix.setMic(true)
    expect(f.loudness(mic)).toBe(1)
    mix.setMic(false)
    expect(f.loudness(mic)).toBe(0)
    expect(f.loudness(tab)).toBe(1)
    expect(mix.track.id).toBe("mixed")
  })

  test("without a microphone the other sounds are mixed and turning it on does nothing", () => {
    const f = fakeContext()
    const screen = fakeStream(new FakeTrack("audio", "system-audio"))
    const mix = mixSound(f.context, [screen], null)
    mix.setMic(true)
    expect(f.loudness(screen)).toBe(1)
  })

  test("a silent constant source always plays into the mix: without one Firefox holds back a new take's chunks while the microphone is off", () => {
    const f = fakeContext()
    mixSound(f.context, [], fakeStream(new FakeTrack("audio", "mic")))
    expect(f.constants()).toEqual([0])
    const g = fakeContext()
    mixSound(g.context, [fakeStream(new FakeTrack("audio", "tab-audio"))], null)
    expect(g.constants()).toEqual([0])
  })

  test("close closes the audio context", () => {
    const f = fakeContext()
    mixSound(f.context, [], fakeStream(new FakeTrack("audio", "mic"))).close()
    expect(f.close).toHaveBeenCalledTimes(1)
  })
})
