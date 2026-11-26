import type { CaptureSource } from "../shared/messages"

/** The browser calls, injected so the choice of tracks can be tested without media devices. */
export interface StreamDeps {
  /** The tab's video and sound, from a tabCapture stream id. */
  tabStream(streamId: string): Promise<MediaStream>
  /** Chrome's share picker; rejects with NotAllowedError when the reporter cancels it. */
  displayStream(surface: "monitor" | "window", systemAudio: boolean): Promise<MediaStream>
  /** The chosen microphone, or the default one for null. */
  micStream(deviceId: string | null): Promise<MediaStream>
  /** Plays a captured tab's sound to the speakers: Chrome mutes a captured tab otherwise. Returns a stop function. */
  playBack(stream: MediaStream): () => void
  /** One audio track from the sound of every stream and the microphone, which stays silent until `setMic(true)`. */
  mixAudio(streams: MediaStream[], mic: MediaStream | null): Mix
  compose(tracks: MediaStreamTrack[]): MediaStream
}

export type OpenedStream =
  | {
      kind: "ok"
      stream: MediaStream
      /** The microphone is heard in the recording now. */
      micOn: boolean
      /** A microphone track exists, so it can be turned on or off while recording. */
      micAvailable: boolean
      /** Turns the microphone on or off; returns whether it is on now (always false without one). */
      setMic(on: boolean): boolean
      release(): void
    }
  | { kind: "cancelled" }

export interface Mix {
  track: MediaStreamTrack
  setMic(on: boolean): void
  close(): void
}

export type MixContext = Pick<
  AudioContext,
  "createMediaStreamSource" | "createGain" | "createConstantSource" | "createMediaStreamDestination" | "close"
>

/**
 * Firefox's MediaRecorder holds back a take's chunks (the first ~10 s, or all of a second take) while the mix
 * carries no live sound: so the microphone is muted with a volume of zero rather than `track.enabled = false`, and a
 * constant source of silence always plays into the mix.
 */
export function mixSound(context: MixContext, streams: MediaStream[], mic: MediaStream | null): Mix {
  const destination = context.createMediaStreamDestination()
  for (const stream of streams) context.createMediaStreamSource(stream).connect(destination)
  const silence = context.createConstantSource()
  silence.offset.value = 0
  silence.connect(destination)
  silence.start()
  const micVolume = context.createGain()
  micVolume.gain.value = 0
  if (mic) context.createMediaStreamSource(mic).connect(micVolume).connect(destination)
  const [track] = destination.stream.getAudioTracks()
  return {
    track: track as MediaStreamTrack,
    setMic: (on) => {
      micVolume.gain.value = on ? 1 : 0
    },
    close: () => void context.close().catch(() => {}),
  }
}

function isCancel(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")
}

/** The stream to record: the source's video plus one mixed audio track, when there is any sound. */
export async function openRecordingStream(
  capture: CaptureSource,
  mic: boolean,
  deps: StreamDeps,
  micDeviceId: string | null = null,
): Promise<OpenedStream> {
  let source: MediaStream
  let stopPlayback = () => {}
  if (capture.kind === "tab") {
    source = await deps.tabStream(capture.streamId)
    if (source.getAudioTracks().length > 0) stopPlayback = deps.playBack(source)
  } else {
    try {
      source = await deps.displayStream(capture.surface, capture.systemAudio)
    } catch (error) {
      if (isCancel(error)) return { kind: "cancelled" }
      throw error
    }
  }

  // Opened even when off, silent in the mix, so it can be turned on mid-recording. A microphone that is
  // blocked, unplugged or busy must not cost the reporter the recording.
  const micSource = await deps.micStream(micDeviceId).catch(() => null)
  const micStream = micSource && micSource.getAudioTracks().length > 0 ? micSource : null
  const sounding = source.getAudioTracks().length > 0 ? [source] : []
  const mix = sounding.length > 0 || micStream ? deps.mixAudio(sounding, micStream) : null
  const setMic = (on: boolean) => {
    if (!micStream || !mix) return false
    mix.setMic(on)
    return on
  }
  setMic(mic)
  const stream = deps.compose([...source.getVideoTracks(), ...(mix ? [mix.track] : [])])

  return {
    kind: "ok",
    stream,
    micOn: micStream !== null && mic,
    micAvailable: micStream !== null,
    setMic,
    release: () => {
      for (const track of [...source.getTracks(), ...(micSource?.getTracks() ?? [])]) track.stop()
      mix?.close()
      stopPlayback()
    },
  }
}
