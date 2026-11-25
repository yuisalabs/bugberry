import type { RecordingNote } from "@bugberry/capture"
import type { ReplayEvent, ReplayFrame } from "@bugberry/shared"
import { BUILT_IN_TEMPLATES, buildMaterial, templateFor } from "@bugberry/ai-write"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { browser } from "wxt/browser"
import { aiPath, writeWithAi } from "../../lib/ai/ai-assist"
import { createBugberryApi, type Project, type Workspace } from "../../lib/server/api"
import { relayFetcher } from "../../lib/server/api-relay"
import { BUILD_SERVER_ORIGIN, browserSettingsStorage, includeCityStorage, lastWorkspaceStorage } from "../../lib/server/browser-settings"
import { createIndexedDbDraftStore, saveAnnotations } from "../../lib/drafts/draft-store"
import { createDraftWriter } from "../../lib/drafts/draft-writer"
import { deleteUnlessSending, draftLock, takeOutOfQueue } from "../../lib/drafts/draft-lock"
import { newOutbox } from "../../lib/drafts/outbox"
import { type EditorDeps, loadDestination, loadEditor, loadProjects } from "../../lib/review/editor-load"
import { limitsFor } from "../../lib/server/limits"
import { currentCoordinates, locationForSend, toggleCity } from "../../lib/review/location"
import type { OutboxFlushRequest, RecoverRecordingsRequest, ReviewAgainRequest, ReviewAnotherRequest } from "../../lib/shared/messages"
import { isSignedOut } from "../../lib/drafts/popup"
import { reviewMarkers, trimPayload } from "../../lib/review/review-data"
import { draftKept, draftWithNotes, trimLocked } from "../../lib/review/review-draft"
import { createReviewLimits, type LimitNote, NO_LIMIT_NOTE, openDashboardFor } from "../../lib/review/review-limits"
import { signInUrl } from "../../lib/server/session"
import { loadSettings, type Settings } from "../../lib/server/settings"
import { lastFrameJpeg, makeThumbnail } from "../../lib/review/thumbnail"
import { browserThumbnailDeps } from "../../lib/review/thumbnail-browser"
import { type PreparedMedia, prepareVideo } from "../../lib/review/trim-send"
import { whenBack } from "../../lib/shared/when-back"
import type { trimVideo as TrimVideo } from "../../lib/review/trim-video"
import type { ReportDraft } from "../../lib/shared/types"
import { putFile, type ReportForm, submitDraft, type UploadProgress } from "../../lib/review/upload"
import type { AnnotationCanvasHandle } from "./AnnotationCanvas"
import { ReviewMedia } from "./ReviewMedia"
import { type Assignable, ReviewView, type ReviewStatus } from "./ReviewView"
import { useAiSetup } from "./use-ai-setup"
import { useSentReport } from "./use-sent-report"
import { useReplayPosition } from "./use-replay-position"
import { useTrim } from "./use-trim"

const store = createIndexedDbDraftStore()
const writeDraft = createDraftWriter(store)
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
/** The encoder (mediabunny) loads only when a trimmed recording is sent: most reviews never need it. */
const trimVideo: typeof TrimVideo = async (...args) => (await import("../../lib/review/trim-video")).trimVideo(...args)
/**
 * Over a page, Firefox sends this frame's requests without the sign-in cookie (they count as cross-site), so
 * they go through the background there. Chrome and Opera, and the review in a tab of its own, fetch directly.
 */
const relayed = import.meta.env.FIREFOX && new URLSearchParams(location.search).get("embedded") === "1"
const apiOf = (settings: Settings) =>
  createBugberryApi(settings, relayed ? relayFetcher((request) => browser.runtime.sendMessage(request)) : fetch)

const editorDeps: Omit<EditorDeps, "createObjectURL"> = {
  loadSettings: () => loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN),
  getDraft: (id) => store.get(id),
  listWorkspaces: (settings) => apiOf(settings).listWorkspaces(),
  me: (settings) => apiOf(settings).me(),
  lastWorkspaceId: () => lastWorkspaceStorage.get(),
  listProjects: (settings, workspaceId) => apiOf(settings).listProjects(workspaceId),
  createImageBitmap: (blob) => createImageBitmap(blob),
  recoverRecordings: () => browser.runtime.sendMessage({ type: "bugberry:recover-recordings" } satisfies RecoverRecordingsRequest),
}

type Loaded = {
  draft: ReportDraft
  videoUrl: string | null
  image: ImageBitmap | null
  replay: { events: ReplayEvent[]; frames: ReplayFrame[] } | null
  workspaces: Workspace[]
  workspaceId: string | null
  email: string | null
  name: string | null
  projects: Project[]
  signedOut: boolean
  signInUrl: string | null
}

/** The review: over the recorded page (embedded in the page layer's iframe) or in a tab of its own. */
export function App({ draftId, embedded }: { draftId: string; embedded: boolean }) {
  const canvas = useRef<AnnotationCanvasHandle>(null)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<ReviewStatus>("ready")
  const [progress, setProgress] = useState<UploadProgress | null>(null)
  /** The whole percent last shown: the browser reports progress many times a second, the bar needs it once per percent. */
  const shownPercent = useRef(-1)
  const [projects, setProjects] = useState<Project[]>([])
  const [includeCity, setIncludeCity] = useState(false)
  const [cityNote, setCityNote] = useState<string | null>(null)
  // The selected workspace under ACCOUNT_LIMITS: its usage for this kind, and whether "Create report" waits.
  const [limitNote, setLimitNote] = useState<LimitNote>(NO_LIMIT_NOTE)
  const [members, setMembers] = useState<Assignable[]>([])
  const video = useRef<HTMLVideoElement>(null)
  // Recordings: the part that is sent, the strip's frames, and how far the trimmed video's encoding is while
  // sending (null when it isn't encoding).
  const { trim, setTrim, position, setPosition, playing, setPlaying, frames, saveTrim, changeTrim, seekTo, playTrim } = useTrim(
    draftId,
    video,
    writeDraft,
    loaded?.draft,
  )
  const replayPosition = useReplayPosition()
  const [preparing, setPreparing] = useState<number | null>(null)
  const [locked, setLocked] = useState(false)
  const { aiSetup, personalKey, serverUrl, loadAi } = useAiSetup(apiOf)
  const { sentDetails, trackers, trackerNote, needsProject, loadSent, moveToProject, changeVisibility, sendToTracker } = useSentReport(
    projects,
    apiOf,
  )

  /** The people of a workspace, for Assignee; none when the server can't say. */
  const loadMembers = useCallback(async (workspaceId: string | null) => {
    const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
    if (!settings || !workspaceId) return setMembers([])
    const listed = await apiOf(settings)
      .listMembers(workspaceId)
      .catch(() => [])
    setMembers(listed.map((member) => ({ id: member.id, name: member.name ?? "", email: member.email })))
  }, [])


  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    const deps: EditorDeps = {
      ...editorDeps,
      createObjectURL: (blob) => {
        objectUrl = URL.createObjectURL(blob)
        return objectUrl
      },
    }
    takeOutOfQueue(store, draftId)
      .catch(() => undefined)
      .then(() => loadEditor(draftId, deps, () => cancelled))
      .then((state) => {
        if (!state || cancelled) return
        if (state.kind === "error") return setError(state.message)
        setLoaded(state)
        if (state.draft.captureType === "video") setTrim(state.draft.trim ?? null)
        setLocked(trimLocked(state.draft))
        setProjects(state.projects)
        void loadMembers(state.workspaceId)
        void loadAi(state.workspaceId)
        // Signed out, an earlier failure isn't shown: sending waits for signing in.
        if (state.draft.status === "failed" && !state.signedOut) setStatus({ failed: state.draft.error ?? "Upload failed" })
        if (state.draft.status === "queued") setStatus("queued")
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
    void includeCityStorage.get().then(setIncludeCity)
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [draftId, loadMembers, loadAi])

  // Edits are kept in the draft as they happen (debounced), so closing the tab or the page loses nothing.
  // Not while sending: the upload writes the draft then.
  const saving = useRef<ReturnType<typeof setTimeout> | null>(null)
  const busy = status === "sending" || (typeof status === "object" && "sent" in status)
  const keepEdits = useCallback(
    (form: ReportForm, notes: RecordingNote[]) => {
      if (saving.current) clearTimeout(saving.current)
      if (busy) return
      saving.current = setTimeout(() => {
        void writeDraft(draftId, (current) => (current.status !== "uploading" ? draftKept(current, form, notes) : null))
      }, 400)
    },
    [draftId, busy],
  )

  // Signed in from another tab: back here, the workspaces and Create report appear without reopening the draft.
  useEffect(() => {
    if (!loaded?.signedOut) return
    let cancelled = false
    const recheck = async () => {
      const settings = await editorDeps.loadSettings()
      const draft = await store.get(draftId)
      if (!settings || !draft || cancelled) return
      const destination = await loadDestination(settings, draft, editorDeps)
      if (destination.signedOut || cancelled) return
      setLoaded((current) => current && { ...current, ...destination })
      setProjects(destination.projects)
      void loadMembers(destination.workspaceId)
      void loadAi(destination.workspaceId)
    }
    const stop = whenBack(window, document, () => void recheck())
    return () => {
      cancelled = true
      stop()
    }
  }, [loaded?.signedOut, draftId, loadMembers])

  const limits = useMemo(
    () =>
      loaded && !loaded.signedOut
        ? createReviewLimits(
            {
              // A replay counts as a recording, as on the server.
              kind: loaded.draft.captureType === "screenshot" ? "screenshot" : "video",
              // The part of the recording that is sent; the server checks the length again.
              durationMs:
                loaded.draft.captureType === "screenshot" ? 0 : trim ? trim.endMs - trim.startMs : (loaded.draft.durationMs ?? 0),
              fullDurationMs: loaded.draft.captureType === "screenshot" ? 0 : (loaded.draft.durationMs ?? 0),
              workspaces: loaded.workspaces,
              fetchLimits: async (workspaceId) => {
                const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
                return settings ? limitsFor(apiOf(settings), workspaceId) : null
              },
              currentDraft: () => store.get(draftId),
              onChange: setLimitNote,
            },
            loaded.workspaceId,
          )
        : null,
    [draftId, loaded, trim],
  )
  const refreshLimits = useCallback(() => void limits?.refresh(), [limits])
  useEffect(refreshLimits, [refreshLimits])

  // Back from the dashboard after deleting a report: a slot may be free now.
  useEffect(() => {
    if (busy) return
    const again = () => {
      if (document.visibilityState === "visible") refreshLimits()
    }
    window.addEventListener("focus", again)
    document.addEventListener("visibilitychange", again)
    return () => {
      window.removeEventListener("focus", again)
      document.removeEventListener("visibilitychange", again)
    }
  }, [busy, refreshLimits])

  const openDashboard = async () => {
    const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
    const workspaceId = limits?.selected()
    if (!settings || !workspaceId) return
    await openDashboardFor(workspaceId, settings.serverUrl, {
      setCurrentWorkspace: (id) => apiOf(settings).setCurrentWorkspace(id),
      openTab: (url) => browser.tabs.create({ url }),
    })
  }

  const close = () => {
    if (embedded) window.parent.postMessage({ bugberry: "review-close" }, "*")
    else window.close()
  }

  const changeWorkspace = async (id: string) => {
    void limits?.select(id)
    const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
    if (settings) setProjects((await loadProjects(editorDeps, settings, id)).projects)
    void loadMembers(id)
    void loadAi(id)
  }

  const changeIncludeCity = async (on: boolean) => {
    const result = await toggleCity(on, () => currentCoordinates(navigator.geolocation))
    setIncludeCity(result.includeCity)
    setCityNote(result.note)
    await includeCityStorage.set(result.includeCity)
  }

  // Leaving while the trimmed video is being made loses that work: the browser asks first.
  useEffect(() => {
    if (preparing === null) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", ask)
    return () => window.removeEventListener("beforeunload", ask)
  }, [preparing])

  const send = async (form: ReportForm, notes: RecordingNote[], options: { fullVideo?: boolean } = {}) => {
    const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
    if (!settings || !loaded) return
    // An autosave still waiting would land in the middle of the send; the send saves the notes itself.
    if (saving.current) clearTimeout(saving.current)
    setStatus("sending")
    // The strip's latest range is what is sent.
    await saveTrim()
    setProgress(null)
    shownPercent.current = -1
    const onProgress = (next: UploadProgress) => {
      const percent = next.total > 0 ? Math.floor((next.sent / next.total) * 100) : 100
      if (percent === shownPercent.current) return
      shownPercent.current = percent
      setProgress(next)
    }
    try {
      await writeDraft(draftId, (stored) => draftWithNotes(stored, notes))
      const current = (await store.get(draftId)) ?? draftWithNotes(loaded.draft, notes)
      // prepareVideo marks the draft as sending once its media is ready: from then on the trim stays as sent, as
      // part of the video may reach the server. A failed encode leaves the trim open to change.
      let prepared: PreparedMedia | null = null
      if (current.captureType === "video" && options.fullVideo) {
        prepared = await prepareVideo(current, { store, trimVideo }, undefined, { fullVideo: true })
        setTrim(null)
      } else if (current.captureType === "video") {
        setPreparing(0)
        try {
          prepared = await prepareVideo(current, { store, trimVideo }, setPreparing)
        } catch (cause) {
          setStatus({ trimFailed: cause instanceof Error ? cause.message : String(cause) })
          return
        } finally {
          setPreparing(null)
        }
      }
      if (prepared) setLocked(true)
      let media: Blob | null = prepared
        ? prepared.media
        : current.captureType === "video"
          ? current.video
          : current.captureType === "replay"
            ? current.replay
            : null
      if (current.captureType === "screenshot" && canvas.current) {
        // Saved first, so a draft reopened after a failure still carries its blur.
        await saveAnnotations(store, draftId, canvas.current.getShapes())
        media = await canvas.current.exportPng()
      }
      if (!media) throw new Error("The report's media isn't available")
      const thumbnail = await makeThumbnail(
        media,
        {
          captureType: current.captureType,
          durationMs: prepared ? prepared.durationMs : current.captureType === "screenshot" ? null : current.durationMs,
          lastFrame: lastFrameJpeg(loaded.replay?.frames),
        },
        browserThumbnailDeps,
      )
      // Saved before the first byte goes out, so the background can finish the send if this tab can't.
      await writeDraft(draftId, (stored) => ({ ...stored, outbox: newOutbox(stored, media, thumbnail, settings.serverUrl, Date.now()) }))
      // Over someone else's page the city can't be asked for, so only the tab version sends one.
      const asked = embedded ? { includeCity, location: null, note: null } : await locationForSend(includeCity, () => currentCoordinates(navigator.geolocation))
      const result = await submitDraft(
        draftId,
        form,
        media,
        { api: apiOf(settings), store, putFile: (target, body, onSent) => putFile(target, body, onSent), sleep, lock: draftLock, serverUrl: settings.serverUrl },
        thumbnail,
        { location: asked.location, onProgress, ...(prepared ? { payload: prepared.payload, durationMs: prepared.durationMs } : {}) },
      )
      if (form.workspaceId) await lastWorkspaceStorage.set(form.workspaceId)
      // The report exists by now: a refused assignment leaves it unassigned rather than unsent.
      if (form.assigneeId) await apiOf(settings).updateReport(result.id, { assigneeId: form.assigneeId }).catch(() => undefined)
      setStatus({ sent: result })
      void loadSent(result.id)
    } catch (cause) {
      if ((await store.get(draftId))?.status === "queued") {
        setStatus("queued")
        void browser.runtime.sendMessage({ type: "bugberry:outbox-flush" } satisfies OutboxFlushRequest).catch(() => undefined)
        return
      }
      if (isSignedOut(cause)) setStatus({ signedOut: signInUrl(settings.serverUrl) })
      else setStatus({ failed: cause instanceof Error ? cause.message : String(cause) })
      refreshLimits()
    }
  }

  if (error) return <p className="p-6 text-danger-subtle-foreground">{error}</p>
  if (!loaded) return embedded ? null : <p className="p-6">Loading…</p>
  const { draft } = loaded
  const sent = typeof status === "object" && "sent" in status ? status.sent : null
  const startedAt = draft.captureType === "screenshot" ? 0 : (draft.recordingStartedAt ?? draft.debuggerPayload?.recordingStartedAt ?? 0)
  // Markers stay where they are in the uncut video; those in the parts cut off go.
  const payload = draft.debuggerPayload
  const markerEvents = payload && trim ? trimPayload(payload, startedAt, trim).events : (payload?.events ?? [])
  // Without the server's templates (an older server), a personal key still writes with the built-in ones.
  const setup = aiSetup?.setup ?? null
  const aiTemplates = setup?.templates ?? BUILT_IN_TEMPLATES.map((template, index) => ({ id: `built-in-${index}`, ...template }))
  const path = aiPath(personalKey, setup)
  const ai = aiSetup
    ? {
        path,
        templates: aiTemplates,
        templateFor: (projectId: string | null) =>
          setup ? templateFor(setup, projectId) : (aiTemplates[0]?.id ?? null),
        isAdmin: setup?.role === "admin",
        settingsUrl: `${serverUrl ?? ""}/app/settings/ai#write`,
        error: aiSetup.error,
      }
    : null
  const onAiWrite = async ({ templateId, hint }: { templateId: string; hint: { title: string; description: string } }) => {
    const settings = await loadSettings(browserSettingsStorage, BUILD_SERVER_ORIGIN)
    const template = aiTemplates.find((entry) => entry.id === templateId)
    if (!settings || !aiSetup || !path || !template || !payload) throw new Error("Write with AI isn't available for this report.")
    const includeResponseBodies = setup?.sendResponseBodies ?? false
    const material = buildMaterial({
      payload: trim ? trimPayload(payload, startedAt, trim) : payload,
      page: draft.page,
      device: draft.device,
      includeResponseBodies,
    })
    return writeWithAi(
      { path, api: apiOf(settings), sendMessage: (request) => browser.runtime.sendMessage(request), workspaceId: aiSetup.workspaceId },
      { material, template, hint, includeResponseBodies },
    )
  }

  return (
    <ReviewView
      embedded={embedded}
      draft={draft}
      media={
        <ReviewMedia
          draft={draft}
          videoUrl={loaded.videoUrl}
          image={loaded.image}
          replay={loaded.replay}
          markers={reviewMarkers(markerEvents, startedAt)}
          videoRef={video}
          canvasRef={canvas}
          range={trim}
          onVideoTime={(ms) => {
            setPosition(ms)
            setPlaying(Boolean(video.current && !video.current.paused))
          }}
          replayPosition={replayPosition}
        />
      }
      workspaces={loaded.workspaces}
      workspaceId={loaded.workspaceId}
      ai={ai}
      onAiWrite={onAiWrite}
      onAiRetry={() => void loadAi(aiSetup?.workspaceId ?? loaded.workspaceId)}
      signInUrl={loaded.signInUrl}
      projects={projects}
      members={members}
      mediaSize={draft.captureType === "screenshot" && loaded.image ? { width: loaded.image.width, height: loaded.image.height } : null}
      email={loaded.email}
      name={loaded.name}
      status={status}
      uploadProgress={status === "sending" ? progress : null}
      trim={trim}
      trimLocked={locked}
      trimFrames={frames ?? []}
      onTrimSeek={seekTo}
      trimPosition={position}
      trimPlaying={playing}
      onTrimPlay={playTrim}
      onTrimChange={changeTrim}
      onTrimPreview={seekTo}
      preparing={preparing}
      replayStrip={loaded.replay && { frames: loaded.replay.frames, position: replayPosition }}
      includeCity={includeCity}
      cityNote={cityNote}
      onSend={(form, notes, options) => void send(form, notes, options)}
      onDiscard={async () => {
        if (await deleteUnlessSending(store, draftId)) close()
        else setStatus({ failed: "This report is being sent right now, so it can't be discarded." })
      }}
      onAgain={async () => {
        // Over a page the background takes the review off first; a review tab closes once it has answered.
        const again: ReviewAgainRequest = { type: "bugberry:review-again", draftId }
        const result = (await browser.runtime.sendMessage(again).catch(() => null)) as { ok?: unknown; error?: unknown } | null
        if (result?.ok === false && typeof result.error === "string" && result.error !== "Cancelled") setStatus({ failed: result.error })
        else if (!embedded) window.close()
      }}
      onClose={async (kept) => {
        if (kept) {
          await saveTrim()
          await writeDraft(draftId, (current) => draftKept(current, kept.form, kept.notes))
        }
        close()
      }}
      onChange={keepEdits}
      onWorkspaceChange={(id) => void changeWorkspace(id)}
      usage={limitNote.usage}
      limitWarning={limitNote.warning}
      sendBlocked={limitNote.blocked}
      fullVideoTooLong={limitNote.fullTooLong}
      onOpenDashboard={limitNote.admin ? () => void openDashboard() : undefined}
      onIncludeCityChange={(on) => void changeIncludeCity(on)}
      sentDetails={sentDetails}
      trackers={trackers}
      trackerNote={trackerNote}
      needsProject={needsProject}
      onPickProject={sent ? (projectId) => moveToProject(sent.id, projectId) : undefined}
      onVisibilityChange={sent ? (visibility) => void changeVisibility(sent.id, visibility) : undefined}
      onSendToTracker={sent ? (id) => void sendToTracker(sent.id, id) : undefined}
      onAnother={
        draft.tabId === undefined
          ? undefined
          : async () => {
              // The background takes the review off the page first, then takes the new capture there.
              const another: ReviewAnotherRequest = {
                type: "bugberry:review-another",
                captureType: draft.captureType,
                tabId: draft.tabId as number,
                ...(draft.captureType === "screenshot" && draft.screenshotMode ? { mode: draft.screenshotMode } : {}),
              }
              const result = (await browser.runtime.sendMessage(another).catch(() => null)) as { ok?: unknown } | null
              if (!embedded && result?.ok !== false) window.close()
            }
      }
    />
  )
}
