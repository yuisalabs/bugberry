import type { ChunkStore } from "../drafts/chunk-store"
import type { OffscreenMessage } from "../shared/messages"
import { type ChunkSink, type Recording, type RecordingDeps, type RecordingEndReason, startRecording } from "./recorder"
import { type OpenedStream, openRecordingStream, type StreamDeps } from "./recording-stream"
import { withWebmDuration } from "@bugberry/capture"

/**
 * The recorder behind the `bugberry:offscreen-*` messages, wherever it runs: Chrome's offscreen document,
 * or Firefox's recorder window. Each chunk goes to IndexedDB as it is recorded, and at Stop the joined video
 * replaces them in the draft; runtime messages cannot carry Blobs.
 */
export interface RecorderHandlerDeps {
  chunks: ChunkStore
  recording: RecordingDeps
  stream: StreamDeps
  /** The recording ended by itself (time limit, size, source gone, error). */
  noticeEnded(reason: RecordingEndReason): void
}

export type RecorderReply =
  | { ok: true; micOn?: boolean; micAvailable?: boolean; startedAt?: number; durationMs?: number }
  | { ok: false; error: string; code?: "cancelled" }

type OpenedRecording = Extract<OpenedStream, { kind: "ok" }>

/**
 * Writes one take's chunks under `draftId`; `next` numbers them across the takes of one open.
 * Collects only its own take: a Restart whose clear failed leaves the old one's chunks behind. */
function chunkSink(chunks: ChunkStore, draftId: string, take: number, next: () => number): ChunkSink {
  return {
    write: (blob, activeMs) => chunks.append({ draftId, n: next(), take, activeMs, at: Date.now(), blob }),
    collect: async () => (await chunks.read(draftId)).filter((chunk) => chunk.take === take).map((chunk) => chunk.blob),
    discard: () => chunks.clear(draftId),
  }
}

export function createRecorderHandler(deps: RecorderHandlerDeps) {
  /**
   * The stream from `open`, and the take running on it since `begin` (null before it, and after a Restart).
   * `takes` and `chunks` count what this open has begun and written, so a new take never reuses a chunk's key.
   */
  let opened: {
    draftId: string
    stream: OpenedRecording
    maxBytes: number
    maxMs: number
    recording: Recording | null
    takes: number
    chunks: number
  } | null = null

  async function handle(message: OffscreenMessage): Promise<RecorderReply> {
    switch (message.type) {
      case "bugberry:offscreen-open": {
        if (opened) return { ok: false, error: "Another recording is still running" }
        const stream = await openRecordingStream(message.capture, message.mic, deps.stream, message.micDeviceId)
        if (stream.kind === "cancelled") return { ok: false, error: "Cancelled", code: "cancelled" }
        opened = { draftId: message.draftId, stream, maxBytes: message.maxBytes, maxMs: message.maxMs, recording: null, takes: 0, chunks: 0 }
        return { ok: true, micOn: stream.micOn, micAvailable: stream.micAvailable }
      }
      case "bugberry:offscreen-begin": {
        if (!opened || opened.recording) return { ok: false, error: "Nothing to begin" }
        const current = opened
        const sink = chunkSink(deps.chunks, current.draftId, current.takes++, () => current.chunks++)
        const recording = startRecording(current.stream.stream, deps.recording, deps.noticeEnded, { maxBytes: current.maxBytes, maxMs: current.maxMs, sink })
        current.recording = recording
        return { ok: true, startedAt: recording.startedAt }
      }
      case "bugberry:offscreen-pause":
        opened?.recording?.pause()
        return { ok: true }
      case "bugberry:offscreen-resume":
        opened?.recording?.resume()
        return { ok: true }
      case "bugberry:offscreen-mic":
        return { ok: true, micOn: opened?.stream.setMic(message.on) ?? false }
      case "bugberry:offscreen-restart":
        try {
          await opened?.recording?.cancel()
        } finally {
          if (opened) opened.recording = null
        }
        return { ok: true }
      case "bugberry:offscreen-discard": {
        const dropping = opened
        opened = null
        try {
          await dropping?.recording?.cancel()
        } finally {
          dropping?.stream.release()
        }
        return { ok: true }
      }
      case "bugberry:offscreen-stop": {
        const stopping = opened
        if (!stopping?.recording) return { ok: false, error: "No recording is running" }
        try {
          const { video, durationMs } = await stopping.recording.stop()
          if (!(await deps.chunks.finish(stopping.draftId, video, durationMs))) {
            // The reporter threw the draft away while recording: its chunks go too.
            await deps.chunks.clear(stopping.draftId)
            return { ok: false, error: "Recording draft not found" }
          }
          return { ok: true, durationMs }
        } catch (error) {
          // The chunks stay, so the recording is not lost with the failed save.
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        } finally {
          stopping.stream.release()
          // Released only once the stop has settled, so no new recording can start in between.
          opened = null
        }
      }
    }
  }

  return { handle }
}

/** Chrome's tab-capture constraints are not in the standard MediaTrackConstraints type. */
function tabConstraints(streamId: string): MediaStreamConstraints {
  const mandatory = { chromeMediaSource: "tab", chromeMediaSourceId: streamId }
  return { audio: { mandatory }, video: { mandatory } } as unknown as MediaStreamConstraints
}

/** The chosen microphone as `ideal`: one unplugged since it was chosen falls back to another instead of failing. */
export function micConstraints(deviceId: string | null): MediaStreamConstraints {
  return { audio: deviceId ? { deviceId: { ideal: deviceId } } : true }
}

/** MediaRecorder and media devices from the page's globals. */
export function createMediaDeps(): { recording: RecordingDeps; stream: StreamDeps } {
  const recording: RecordingDeps = {
    createRecorder: (stream, options, handlers) => {
      const recorder = new MediaRecorder(stream as unknown as MediaStream, options)
      recorder.ondataavailable = (event) => handlers.onData(event.data)
      recorder.onstop = () => handlers.onStop()
      recorder.onerror = () => handlers.onError()
      return recorder
    },
    isTypeSupported: (type) => MediaRecorder.isTypeSupported(type),
    fixDuration: withWebmDuration,
    now: Date.now,
    setTimer: (callback, ms) => {
      const id = setTimeout(callback, ms)
      return () => clearTimeout(id)
    },
  }

  const stream: StreamDeps = {
    tabStream: (streamId) => navigator.mediaDevices.getUserMedia(tabConstraints(streamId)),
    displayStream: (surface, systemAudio) =>
      navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: surface },
        audio: systemAudio,
        // Chrome-only options (other browsers ignore them): tick "Also share system audio", and let the
        // reporter pick the browser's own windows.
        systemAudio: systemAudio ? "include" : "exclude",
        selfBrowserSurface: "include",
      } as DisplayMediaStreamOptions),
    micStream: (deviceId) => navigator.mediaDevices.getUserMedia(micConstraints(deviceId)),
    playBack: (source) => {
      const context = new AudioContext()
      context.createMediaStreamSource(source).connect(context.destination)
      return () => void context.close().catch(() => {})
    },
    mixAudio: (streams) => {
      const context = new AudioContext()
      const destination = context.createMediaStreamDestination()
      for (const source of streams) context.createMediaStreamSource(source).connect(destination)
      const [track] = destination.stream.getAudioTracks()
      return { track: track as MediaStreamTrack, close: () => void context.close().catch(() => {}) }
    },
    compose: (tracks) => new MediaStream(tracks),
  }

  return { recording, stream }
}
