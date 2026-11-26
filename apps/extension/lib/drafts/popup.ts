import { ApiError } from "../server/api"
import { type CaptureResult, capturable, UNCAPTURABLE } from "../capture/capture-flow"
import { type CapturePrefs, effectiveSource, type RecordSource, type ScreenshotMode } from "../capture/capture-prefs"
import { isInterrupted, NO_ROOM_ERROR } from "../recording/interrupted"
import type { RecordingStatus } from "../recording/recording-state"
import type { ReportDraft } from "../shared/types"

/**
 * `recording` is undefined until the background has answered the status request. `sending`: a page or the
 * background holds the draft's lock.
 */
export function draftNote(draft: ReportDraft, recording: RecordingStatus | undefined, sending = false): string | null {
  if (sending) return "(sending…)"
  if (draft.status === "failed") return "(failed)"
  if (draft.status === "queued") return draft.outbox?.lastError === "server" ? "(waiting for the server)" : "(waiting for connection)"
  if (draft.status === "uploading") return "(upload interrupted)"
  if (draft.status !== "recording") return draft.captureType === "video" && draft.endReason === "interrupted" ? "(recovered)" : null
  if (recording === undefined) return "(checking…)"
  if (recording.recording && recording.draftId === draft.id) return "(recording)"
  return draft.error === NO_ROOM_ERROR ? "(not enough disk space)" : "(recording interrupted)"
}

/** A recording draft opens only when it found no room to finish; the review then asks for recovery again. */
export function canOpen(draft: ReportDraft, recording: RecordingStatus | undefined): boolean {
  if (draft.status !== "recording") return true
  if (recording === undefined || (recording.recording && recording.draftId === draft.id)) return false
  return draft.error === NO_ROOM_ERROR
}

/**
 * A draft still being recorded or being sent, or one whose state is not known yet, is not offered for deletion:
 * a send that ends after the delete would write the draft back.
 */
export function canDelete(draft: ReportDraft, recording: RecordingStatus | undefined, sending = false): boolean {
  if (sending) return false
  if (draft.status !== "recording") return true
  if (recording === undefined) return false
  return !(recording.recording && recording.draftId === draft.id)
}

export interface DraftListDeps {
  list(): Promise<ReportDraft[]>
  chunkCount(draftId: string): Promise<number>
  /** Sends `bugberry:recover-recordings`. */
  recover(): Promise<unknown>
}

/**
 * Shows the drafts. When one is an interrupted recording, asks the background to recover it and shows the list
 * again after its answer; once per lister, so a draft left `recording` (no room on disk) isn't asked for again.
 */
export function draftLister(deps: DraftListDeps) {
  let asked = false
  return async (live: Promise<RecordingStatus>, show: (drafts: ReportDraft[]) => void): Promise<void> => {
    const drafts = await deps.list()
    show(drafts)
    if (asked) return
    const status = await live
    const counts = await Promise.all(
      drafts.map((draft) => (draft.status === "recording" ? deps.chunkCount(draft.id).catch(() => 0) : 0)),
    )
    if (asked || !drafts.some((draft, at) => isInterrupted(draft, counts[at] ?? 0, status))) return
    asked = true
    try {
      await deps.recover()
      show(await deps.list())
    } catch {
      // Either failing leaves the first list on screen.
    }
  }
}

const DRAFT_LOCK_PREFIX = "bugberry-draft-"

/** The drafts whose send lock is held, from `navigator.locks.query()`. */
export function sendingDraftIds(held: ReadonlyArray<{ name?: string }>): string[] {
  return held.flatMap(({ name }) => (name?.startsWith(DRAFT_LOCK_PREFIX) ? [name.slice(DRAFT_LOCK_PREFIX.length)] : []))
}

/** The background's answer, or an error when it gave none (the service worker went away mid-call). */
export function replyResult(value: unknown): CaptureResult {
  const reply = value as Partial<{ ok: unknown; draftId: unknown; error: unknown }> | undefined
  if (reply?.ok === true && typeof reply.draftId === "string") return { ok: true, draftId: reply.draftId }
  if (reply?.ok === false && typeof reply.error === "string") return value as CaptureResult
  return { ok: false, error: "The extension didn't respond. Try again." }
}

/** The dashboard session ended (or never started): only a 401 from the server says so. */
export function isSignedOut(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401
}

/** Select area closes the popup before the background answers, so a page that can't be captured is caught here. */
export function uncapturableNote(url: string | undefined): string | null {
  return capturable(url) ? null : UNCAPTURABLE
}

/** A start the background would refuse, said in the popup; anything else closes the popup at once. */
export function recordStartNote(source: RecordSource, url: string | undefined): string | null {
  return source === "tab" && !capturable(url) ? "This page can't be recorded. Open a regular web page (http/https)." : null
}

/** The tile chosen in the popup: its dial takes this screenshot or starts this recording. */
export type CaptureChoice = { kind: "screenshot"; mode: ScreenshotMode } | { kind: "record"; source: RecordSource }

export function choiceOf(prefs: CapturePrefs, tabRecorder: boolean): CaptureChoice {
  return prefs.captureKind === "record"
    ? { kind: "record", source: effectiveSource(prefs.recordSource, tabRecorder) }
    : { kind: "screenshot", mode: prefs.screenshotMode }
}

/** The dial's caption, the note under the chips and the footer's left side. */
export interface CaptureCopy {
  caption: string
  info: string | null
  footer: string
}

const CAPTIONS: Record<ScreenshotMode | RecordSource, string> = {
  visible: "Capture visible area",
  area: "Select an area",
  tab: "Record this tab",
  screen: "Record your screen",
  window: "Record a window",
}

/** `micShort` names the chosen microphone ("Realtek Audio"); null when the microphone is off. */
export function captureCopy(choice: CaptureChoice, micShort: string | null, logsOn: boolean): CaptureCopy {
  const fromThisTab = choice.kind === "record" && choice.source !== "tab"
  const footer = !logsOn ? "Logs aren't available on this page" : fromThisTab ? "Logs from this tab only" : "Console and network attached"
  if (choice.kind === "screenshot") return { caption: CAPTIONS[choice.mode], info: null, footer }
  const info =
    choice.source === "tab"
      ? micShort
        ? `Only this tab is recorded, with your voice from ${micShort}. Other tabs and apps stay private.`
        : "Only this tab is recorded. Other tabs and apps stay private."
      : `Your browser asks which ${choice.source} to share. Logs come from this tab only.`
  return { caption: CAPTIONS[choice.source], info, footer }
}

/** The popup's line next to REC. */
export function recordingLabel(source: RecordSource, sameTab: boolean): string {
  if (source === "screen") return "Recording your screen"
  if (source === "window") return "Recording a window"
  return sameTab ? "Recording this tab" : "Recording another tab"
}

/** "1 error", "9 actions". */
export function countText(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/** What went wrong with Pause, Resume, Restart or Discard from the popup; null when nothing did. */
export function controlError(reply: unknown): string | null {
  const value = reply as Partial<{ ok: unknown; code: unknown; error: unknown }> | undefined
  // A Discard answers "cancelled": the recording was thrown away, as asked.
  if (value?.ok !== false || value.code === "cancelled") return null
  return typeof value.error === "string" ? value.error : "Something went wrong. Try again."
}
