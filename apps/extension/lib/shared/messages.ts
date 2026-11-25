import { CAPTURE_TYPES, type CaptureType, type ReplayEvent, type ReplayWindowMs } from "@bugberry/shared"
import { type CameraShape, isReplayWindow, type RecordSource, type ScreenshotMode } from "../capture/capture-prefs"
import { MAX_RECORDING_MS, type RecordingEndReason } from "../recording/recorder"

export interface ScreenshotRequest {
  type: "bugberry:screenshot"
  tabId: number
  /** Without it, the visible area. */
  mode?: ScreenshotMode
}

/** How to record; a request without them uses the popup's stored choices. */
export interface RecordOptions {
  source: RecordSource
  mic: boolean
  /** The microphone to record from; null or absent is the system's default one. */
  micDeviceId?: string | null
  systemAudio: boolean
  countdown: boolean
  /** The camera bubble on the recorded tab; null or absent is no camera. */
  camera?: CameraChoice | null
}

/** Which camera the bubble shows, and its shape. `deviceId` null is the system's default camera. */
export interface CameraChoice {
  deviceId: string | null
  shape: CameraShape
}

export function isCameraChoice(value: unknown): value is CameraChoice {
  if (typeof value !== "object" || value === null) return false
  const choice = value as Record<string, unknown>
  return (choice.deviceId === null || typeof choice.deviceId === "string") && (choice.shape === "circle" || choice.shape === "rectangle")
}

export interface RecordStartRequest {
  type: "bugberry:record-start"
  tabId: number
  options?: RecordOptions
  /** The agent recorder's limits, read from its server; honoured only in the recorder build, from its own pages. */
  caps?: { maxMs: number; maxBytes: number }
}

/** The agent recorder stops the recording; the review stays closed and the recorder reads the draft itself. */
export interface AutomationStopRequest {
  type: "bugberry:automation-stop"
}


export interface RecordStatusRequest {
  type: "bugberry:record-status"
}

/** Sent by the offscreen recorder when the recording ended by itself. */
export interface RecordingEndedNotice {
  type: "bugberry:recording-ended"
  reason: RecordingEndReason
}

/** Flush script to background, as the recorded page goes away: that document's capture buffer. */
export interface PageFlushMessage {
  type: "bugberry:page-flush"
  documentId: string
  events: unknown[]
  incomplete: unknown[]
  /** The page's custom fields snapshot (JSON text, to keep its key order) and its address, both checked by the background. */
  metadata?: unknown
  url?: unknown
}

/** Flush script to background: a page loaded while a recording runs (counted to spot one that never flushed). */
export interface PageStartMessage {
  type: "bugberry:page-start"
}

/** What to record: a tab by its tabCapture stream id, or a screen or window the reporter picks in Chrome's dialog. */
export type CaptureSource =
  | { kind: "tab"; streamId: string }
  | { kind: "display"; surface: "monitor" | "window"; systemAudio: boolean }

/**
 * Background → offscreen document. `open` gets the stream (and Chrome's share picker) ready; `begin` starts
 * recording after the countdown. The recording ends by itself once the video reaches `maxBytes`, or after `maxMs` of
 * recording time.
 */
export type OffscreenMessage =
  | { type: "bugberry:offscreen-open"; draftId: string; capture: CaptureSource; mic: boolean; micDeviceId: string | null; maxBytes: number; maxMs: number }
  | { type: "bugberry:offscreen-begin" }
  | { type: "bugberry:offscreen-pause" }
  | { type: "bugberry:offscreen-resume" }
  | { type: "bugberry:offscreen-mic"; on: boolean }
  /** Drops the take so far and waits for `begin` again, on the same stream. */
  | { type: "bugberry:offscreen-restart" }
  /** Drops the take and the stream. */
  | { type: "bugberry:offscreen-discard" }
  | { type: "bugberry:offscreen-stop" }

const BARE_OFFSCREEN = new Set([
  "bugberry:offscreen-begin",
  "bugberry:offscreen-pause",
  "bugberry:offscreen-resume",
  "bugberry:offscreen-restart",
  "bugberry:offscreen-discard",
  "bugberry:offscreen-stop",
])

function typeOf(message: unknown): string | null {
  if (typeof message !== "object" || message === null) return null
  const type = (message as { type?: unknown }).type
  return typeof type === "string" ? type : null
}

function field(message: unknown, name: string): unknown {
  return (message as Record<string, unknown>)[name]
}

export function isScreenshotRequest(message: unknown): message is ScreenshotRequest {
  const mode = field(message, "mode")
  return (
    typeOf(message) === "bugberry:screenshot" &&
    typeof field(message, "tabId") === "number" &&
    (mode === undefined || mode === "visible" || mode === "area")
  )
}

export function isRecordStartRequest(message: unknown): message is RecordStartRequest {
  const options = field(message, "options")
  const caps = field(message, "caps")
  return (
    typeOf(message) === "bugberry:record-start" &&
    typeof field(message, "tabId") === "number" &&
    (options === undefined || isRecordOptions(options)) &&
    (caps === undefined || isRecordingCaps(caps))
  )
}

function isRecordingCaps(value: unknown): value is { maxMs: number; maxBytes: number } {
  const { maxMs, maxBytes } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>
  const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0
  return positive(maxMs) && positive(maxBytes) && maxMs <= MAX_RECORDING_MS
}

export function isAutomationStopRequest(message: unknown): message is AutomationStopRequest {
  return typeOf(message) === "bugberry:automation-stop"
}

function isRecordOptions(value: unknown): value is RecordOptions {
  if (typeof value !== "object" || value === null) return false
  const options = value as Record<string, unknown>
  return (
    (options.source === "tab" || options.source === "screen" || options.source === "window") &&
    typeof options.mic === "boolean" &&
    (options.micDeviceId === undefined || options.micDeviceId === null || typeof options.micDeviceId === "string") &&
    typeof options.systemAudio === "boolean" &&
    typeof options.countdown === "boolean" &&
    (options.camera === undefined || options.camera === null || isCameraChoice(options.camera))
  )
}


export function isRecordStatusRequest(message: unknown): message is RecordStatusRequest {
  return typeOf(message) === "bugberry:record-status"
}

export function isPageFlush(message: unknown): message is PageFlushMessage {
  return (
    typeOf(message) === "bugberry:page-flush" &&
    typeof field(message, "documentId") === "string" &&
    Array.isArray(field(message, "events")) &&
    Array.isArray(field(message, "incomplete"))
  )
}

export function isPageStart(message: unknown): message is PageStartMessage {
  return typeOf(message) === "bugberry:page-start"
}

export function isRecordingEndedNotice(message: unknown): message is RecordingEndedNotice {
  return typeOf(message) === "bugberry:recording-ended"
}

export function isOffscreenMessage(message: unknown): message is OffscreenMessage {
  const type = typeOf(message)
  if (type !== null && BARE_OFFSCREEN.has(type)) return true
  if (type === "bugberry:offscreen-mic") return typeof field(message, "on") === "boolean"
  const maxBytes = field(message, "maxBytes")
  const maxMs = field(message, "maxMs")
  return (
    type === "bugberry:offscreen-open" &&
    typeof field(message, "draftId") === "string" &&
    isCaptureSource(field(message, "capture")) &&
    typeof field(message, "mic") === "boolean" &&
    (field(message, "micDeviceId") === null || typeof field(message, "micDeviceId") === "string") &&
    typeof maxBytes === "number" &&
    Number.isFinite(maxBytes) &&
    maxBytes > 0 &&
    typeof maxMs === "number" &&
    maxMs > 0 &&
    maxMs <= MAX_RECORDING_MS
  )
}

function isCaptureSource(value: unknown): value is CaptureSource {
  if (typeof value !== "object" || value === null) return false
  const source = value as Record<string, unknown>
  if (source.kind === "tab") return typeof source.streamId === "string"
  return source.kind === "display" && (source.surface === "monitor" || source.surface === "window") && typeof source.systemAudio === "boolean"
}

/** Bridge content script → background: a page said hello, or asked to become the extension's server. */
export interface BridgeHelloRequest {
  type: "bugberry:bridge-hello"
}

export interface BridgeUseServerRequest {
  type: "bugberry:bridge-use-server"
}

export interface BridgeOpenPopupRequest {
  type: "bugberry:bridge-open-popup"
}

export function isBridgeOpenPopupRequest(message: unknown): message is BridgeOpenPopupRequest {
  return typeOf(message) === "bugberry:bridge-open-popup"
}

export function isBridgeHelloRequest(message: unknown): message is BridgeHelloRequest {
  return typeOf(message) === "bugberry:bridge-hello"
}

export function isBridgeUseServerRequest(message: unknown): message is BridgeUseServerRequest {
  return typeOf(message) === "bugberry:bridge-use-server"
}

/** Firefox's recorder window → background: it listens now, so the background may send it `offscreen-*` messages. */
export interface RecorderReadyNotice {
  type: "bugberry:recorder-ready"
}

export function isRecorderReadyNotice(message: unknown): message is RecorderReadyNotice {
  return typeOf(message) === "bugberry:recorder-ready"
}

/** Background → the page layer of a tab (recording-ui.content.ts). */
export type PageUiMessage =
  | { type: "bugberry:ui-recording"; on: boolean; session: string }
  /** Answered with "done" or "cancel". */
  | { type: "bugberry:ui-countdown" }
  /** Answered with { ok: true } once the review is shown. */
  | { type: "bugberry:ui-review"; draftId: string }
  /** Takes the review off the page, before "Retake" or "Record again" captures it. */
  | { type: "bugberry:ui-review-close" }
  /** Answered with { ok: true } once the prompt is shown over the page: allow the microphone, switch servers, the settings. */
  | { type: "bugberry:ui-prompt"; page: PromptPage; token: string }
  /** Shows the camera bubble for the camera grant `token`, or takes it away. */
  | { type: "bugberry:ui-camera"; on: true; token: string; shape: CameraShape }
  | { type: "bugberry:ui-camera"; on: false }

/** The extension pages shown over the page the reporter is on: questions, and the settings. */
export type PromptPage = "microphone" | "camera" | "confirm-server" | "options"

const PROMPT_PAGES: readonly unknown[] = ["microphone", "camera", "confirm-server", "options"]

export function isPageUiMessage(message: unknown): message is PageUiMessage {
  const type = typeOf(message)
  if (type === "bugberry:ui-countdown" || type === "bugberry:ui-review-close") return true
  if (type === "bugberry:ui-review") return typeof field(message, "draftId") === "string"
  if (type === "bugberry:ui-camera") {
    if (field(message, "on") === false) return true
    const shape = field(message, "shape")
    return field(message, "on") === true && typeof field(message, "token") === "string" && (shape === "circle" || shape === "rectangle")
  }
  if (type === "bugberry:ui-prompt") {
    const page = field(message, "page")
    return PROMPT_PAGES.includes(page) && typeof field(message, "token") === "string"
  }
  return type === "bugberry:ui-recording" && typeof field(message, "on") === "boolean" && typeof field(message, "session") === "string"
}

/** Review page or popup → background: try the drafts waiting for a connection now. */
export interface OutboxFlushRequest {
  type: "bugberry:outbox-flush"
}

export function isOutboxFlushRequest(message: unknown): message is OutboxFlushRequest {
  return typeOf(message) === "bugberry:outbox-flush"
}

/** Page layer → background, when a page loads: is this tab being recorded? */
export interface UiStateRequest {
  type: "bugberry:ui-state"
}

export function isUiStateRequest(message: unknown): message is UiStateRequest {
  return typeOf(message) === "bugberry:ui-state"
}

/** The Recording Bar and the drawing layer → background. Stopping uses the popup's RecordStopRequest. */
/**
 * The Recording Bar and the drawing layer → background. Each names its recording (`session`, from the
 * frame's URL, which the page can't read): a page can embed these frames but can't drive the recording.
 */
export type BarRequest =
  | { type: "bugberry:bar-status"; session: string }
  | { type: "bugberry:record-pause"; session: string }
  | { type: "bugberry:record-resume"; session: string }
  | { type: "bugberry:record-mic"; on: boolean; session: string }
  | { type: "bugberry:record-restart"; session: string }
  | { type: "bugberry:record-discard"; session: string }
  | { type: "bugberry:record-note"; text: string; session: string }
  | { type: "bugberry:bar-stop"; session: string }
  /** The signed-in name, written on notes. */
  | { type: "bugberry:me-name" }

const BARE_BAR = new Set([
  "bugberry:bar-status",
  "bugberry:record-pause",
  "bugberry:record-resume",
  "bugberry:record-restart",
  "bugberry:record-discard",
  "bugberry:bar-stop",
])

export function isBarRequest(message: unknown): message is BarRequest {
  const type = typeOf(message)
  if (type === "bugberry:me-name") return true
  if (typeof field(message, "session") !== "string") return false
  if (type !== null && BARE_BAR.has(type)) return true
  if (type === "bugberry:record-mic") return typeof field(message, "on") === "boolean"
  return type === "bugberry:record-note" && typeof field(message, "text") === "string"
}

export type PopupRecordingAction = "status" | "pause" | "resume" | "restart" | "discard" | "stop"

/** The toolbar popup → background, while a recording runs: its status, or one of the bar's controls. */
export interface PopupRecordingRequest {
  type: "bugberry:popup-recording"
  action: PopupRecordingAction
}

const POPUP_ACTIONS: readonly string[] = ["status", "pause", "resume", "restart", "discard", "stop"]

export function isPopupRecordingRequest(message: unknown): message is PopupRecordingRequest {
  return typeOf(message) === "bugberry:popup-recording" && POPUP_ACTIONS.includes(field(message, "action") as string)
}

/** The popup or the review → background: finish the drafts of recordings that were cut off; answered `{ recovered: string[] }`. */
export interface RecoverRecordingsRequest {
  type: "bugberry:recover-recordings"
}

export function isRecoverRecordingsRequest(message: unknown): message is RecoverRecordingsRequest {
  return typeOf(message) === "bugberry:recover-recordings"
}

/** The review → background: delete this draft and take it again ("Record again", "Retake"). */
export interface ReviewAgainRequest {
  type: "bugberry:review-again"
  draftId: string
}

export function isReviewAgainRequest(message: unknown): message is ReviewAgainRequest {
  return typeOf(message) === "bugberry:review-again" && typeof field(message, "draftId") === "string"
}

/** The review → background, after sending: "Record another" takes a new capture of the same kind on that tab. */
export interface ReviewAnotherRequest {
  type: "bugberry:review-another"
  captureType: CaptureType
  tabId: number
  mode?: ScreenshotMode
}

export function isReviewAnotherRequest(message: unknown): message is ReviewAnotherRequest {
  const kind = field(message, "captureType")
  return typeOf(message) === "bugberry:review-another" && (CAPTURE_TYPES as readonly unknown[]).includes(kind) && typeof field(message, "tabId") === "number"
}

/**
 * The popup → background: show the microphone or camera prompt, which the popup can't show itself, or the
 * settings over the active tab, so the reporter stays on their page.
 */
export interface PopupPromptRequest {
  type: "bugberry:popup-prompt"
  page: "microphone" | "camera" | "options"
  tabId: number | null
}

export function isPopupPromptRequest(message: unknown): message is PopupPromptRequest {
  const tabId = field(message, "tabId")
  const page = field(message, "page")
  return typeOf(message) === "bugberry:popup-prompt" && (page === "microphone" || page === "camera" || page === "options") && (tabId === null || typeof tabId === "number")
}

/** The popup → background: reopen a draft's review over the active tab. */
export interface OpenDraftRequest {
  type: "bugberry:open-draft"
  draftId: string
  tabId: number | null
}

export function isOpenDraftRequest(message: unknown): message is OpenDraftRequest {
  const tabId = field(message, "tabId")
  return typeOf(message) === "bugberry:open-draft" && typeof field(message, "draftId") === "string" && (tabId === null || typeof tabId === "number")
}

/**
 * A prompt page → background: what its ticket asks ("read"), or that it is finished with it ("done"). The
 * ticket is the only way a prompt learns what to ask, so a site embedding the page itself gets nothing.
 */
export interface PromptTicketRequest {
  type: "bugberry:prompt-ticket"
  token: string
  /** "tab": the page can't ask here (a site's policy blocks the microphone), so ask again in a tab of its own. */
  action: "read" | "done" | "tab"
}

export function isPromptTicketRequest(message: unknown): message is PromptTicketRequest {
  const action = field(message, "action")
  return typeOf(message) === "bugberry:prompt-ticket" && typeof field(message, "token") === "string" && (action === "read" || action === "done" || action === "tab")
}

/**
 * The camera bubble → background, naming the grant from its URL: which camera to show ("read"), that its
 * first picture is on screen ("ready"), or that it can't show one ("failed"). Only a bubble inside the
 * granted tab gets an answer.
 */
export interface CameraTicketRequest {
  type: "bugberry:camera-ticket"
  token: string
  action: "read" | "ready" | "failed"
}

export function isCameraTicketRequest(message: unknown): message is CameraTicketRequest {
  const action = field(message, "action")
  return (
    typeOf(message) === "bugberry:camera-ticket" &&
    typeof field(message, "token") === "string" &&
    (action === "read" || action === "ready" || action === "failed")
  )
}

export type ReplayAction = "arm" | "disarm" | "capture" | "status"

/** The popup → background: arm the tab for replay, disarm it, capture its buffer, or ask how it stands. */
export interface ReplayRequest {
  type: "bugberry:replay"
  action: ReplayAction
  tabId: number
  /** Only for "arm". */
  windowMs?: ReplayWindowMs
}

export type ReplayStatus =
  | { armed: false }
  | { armed: true; windowMs: ReplayWindowMs; since: number; degraded: boolean; suspended: boolean }

/** The background → the armed page's recorder. */
export interface ReplayStartMessage {
  type: "bugberry:replay-start"
  windowMs: ReplayWindowMs
}
export interface ReplaySnapshotRequest {
  type: "bugberry:replay-snapshot"
}
export interface ReplayStopMessage {
  type: "bugberry:replay-stop"
}
export type ReplayPageMessage = ReplayStartMessage | ReplaySnapshotRequest | ReplayStopMessage

/** The recorder → background: a screenshot for the buffer, answered `{ jpeg: string | null }`. */
export interface ReplayFrameRequest {
  type: "bugberry:replay-frame"
}

/** The recorder → background: its buffer dropped a segment for the byte cap, or a checkout fit again. */
export interface ReplayDegradedNotice {
  type: "bugberry:replay-degraded"
  degraded: boolean
}

export function isReplayDegradedNotice(message: unknown): message is ReplayDegradedNotice {
  return typeOf(message) === "bugberry:replay-degraded" && typeof field(message, "degraded") === "boolean"
}

/** What the recorder holds, as the page sends it back for a capture. */
export interface ReplaySnapshot {
  events: ReplayEvent[]
  /** The oldest kept checkout. */
  since: number
  bytes: number
  degraded: boolean
}

const REPLAY_ACTIONS: readonly unknown[] = ["arm", "disarm", "capture", "status"]

export function isReplayRequest(message: unknown): message is ReplayRequest {
  const windowMs = field(message, "windowMs")
  return (
    typeOf(message) === "bugberry:replay" &&
    REPLAY_ACTIONS.includes(field(message, "action")) &&
    typeof field(message, "tabId") === "number" &&
    (windowMs === undefined || isReplayWindow(windowMs))
  )
}

export function isReplayFrameRequest(message: unknown): message is ReplayFrameRequest {
  return typeOf(message) === "bugberry:replay-frame"
}

export function isReplayPageMessage(message: unknown): message is ReplayPageMessage {
  const type = typeOf(message)
  if (type === "bugberry:replay-start") return isReplayWindow(field(message, "windowMs"))
  return type === "bugberry:replay-snapshot" || type === "bugberry:replay-stop"
}
