import { describe, expect, test } from "bun:test"
import { ApiError } from "../../lib/server/api"
import { type EditorDeps, loadDestination, loadEditor } from "../../lib/review/editor-load"
import { blurRegion } from "../../lib/annotate/render"
import { encodeReplayMedia } from "@bugberry/shared"
import type { ReplayDraft, ReportDraft } from "../../lib/shared/types"
import { NO_ROOM_ERROR } from "../../lib/recording/interrupted"

const settings = { serverUrl: "https://bugberry.kantor.test" }
const video: ReportDraft = {
  id: "v1",
  createdAt: 1,
  captureType: "video",
  page: { url: "https://app.test/", title: "App" },
  device: { browser: "Chrome", os: "Windows", viewport: "1440x900" },
  video: new Blob(["webm"]),
  durationMs: 1000,
  recordingStartedAt: 1,
  debuggerPayload: null,
  debuggerGzip: null,
  status: "editing",
  error: null,
  session: null,
  form: null,
}

function deps(overrides: Partial<EditorDeps> = {}) {
  const urls: Blob[] = []
  const value: EditorDeps = {
    loadSettings: async () => settings,
    getDraft: async () => video,
    listWorkspaces: async () => [
      { id: "w1", name: "Alpha", role: "admin" as const, owner: false, slug: "alpha", logoUrl: null },
      { id: "w2", name: "Beta", role: "member" as const, owner: false, slug: "beta", logoUrl: null },
    ],
    me: async () => ({ email: "budi@ptmaju.com", name: "Budi" }),
    lastWorkspaceId: async () => "w2",
    listProjects: async (_settings, workspaceId) => [{ id: `p-${workspaceId}`, name: "Web", slug: "web", urlPatterns: [] }] as never,
    createObjectURL: (blob) => {
      urls.push(blob)
      return "blob:video"
    },
    createImageBitmap: async () => ({}) as ImageBitmap,
    recoverRecordings: async () => ({ recovered: [] }),
    ...overrides,
  }
  return { urls, deps: value }
}

describe("loadEditor", () => {
  test("loads my workspaces and the projects of the one I used last", async () => {
    const { deps: ok } = deps()
    expect(await loadEditor("v1", ok, () => false)).toMatchObject({
      kind: "loaded",
      workspaceId: "w2",
      workspaces: [{ id: "w1" }, { id: "w2" }],
      projects: [{ id: "p-w2" }],
      email: "budi@ptmaju.com",
      name: "Budi",
    })
  })

  test("a new report goes to the workspace open in the dashboard, not back to the one sent to last", async () => {
    // A limited account whose own workspace (w2) is full, working in a teammate's unlimited one (w1).
    const { deps: moved } = deps({ me: async () => ({ email: "budi@ptmaju.com", name: "Budi", lastWorkspaceId: "w1" }) })
    expect(await loadEditor("v1", moved, () => false)).toMatchObject({ workspaceId: "w1", projects: [{ id: "p-w1" }] })
    const { deps: left } = deps({ me: async () => ({ email: "budi@ptmaju.com", lastWorkspaceId: "gone" }) })
    expect(await loadEditor("v1", left, () => false)).toMatchObject({ workspaceId: "w2" })
  })

  test("a draft opened again keeps its own workspace over the dashboard's", async () => {
    const { deps: reopened } = deps({
      getDraft: async () => ({ ...video, form: { workspaceId: "w2", projectId: "", title: "", description: "", priority: "none", visibility: "workspace" } }),
      me: async () => ({ email: "budi@ptmaju.com", lastWorkspaceId: "w1" }),
    })
    expect(await loadEditor("v1", reopened, () => false)).toMatchObject({ workspaceId: "w2" })
  })

  test("when the workspace list cannot load, the remembered workspace is kept", async () => {
    const { deps: down } = deps({
      listWorkspaces: async () => {
        throw new ApiError(0, "network", "offline")
      },
    })
    expect(await loadEditor("v1", down, () => false)).toMatchObject({ kind: "loaded", workspaceId: "w2", projectsError: "offline" })
  })

  test("no workspace at all leaves nothing to send to", async () => {
    const { deps: none } = deps({ listWorkspaces: async () => [] })
    expect(await loadEditor("v1", none, () => false)).toMatchObject({ kind: "loaded", workspaceId: null, projects: [] })
  })

  test("without a server the editor says where to choose one", async () => {
    const { deps: none } = deps({ loadSettings: async () => null })
    expect(await loadEditor("d1", none, () => false)).toEqual({
      kind: "error",
      message: "Choose your BugBerry server in the extension settings first.",
    })
  })

  test("opens the draft even when the server is down; the project list can be loaded later", async () => {
    const { deps: down } = deps({
      listProjects: async () => {
        throw new ApiError(0, "network", "Can't reach the BugBerry server")
      },
    })
    const state = await loadEditor("v1", down, () => false)
    expect(state).toMatchObject({ kind: "loaded", videoUrl: "blob:video", projects: [], projectsError: "Can't reach the BugBerry server" })
  })

  test("signed out: the draft opens to be sent later, without an error or a project list", async () => {
    let asked = 0
    const { deps: out } = deps({
      me: async () => {
        throw new ApiError(401, "unauthorized", "Your session ended. Sign in, then send again.")
      },
      listProjects: async () => {
        asked++
        return []
      },
    })
    const state = await loadEditor("v1", out, () => false)
    expect(state).toMatchObject({
      kind: "loaded",
      videoUrl: "blob:video",
      signedOut: true,
      signInUrl: "https://bugberry.kantor.test/login",
      workspaces: [],
      projectsError: null,
    })
    expect(asked).toBe(0)
  })

  test("after signing in elsewhere, the destination loads again without reopening the draft", async () => {
    const { deps: back } = deps()
    expect(await loadDestination(settings, video, back)).toMatchObject({
      signedOut: false,
      signInUrl: null,
      workspaceId: "w2",
      email: "budi@ptmaju.com",
      projects: [{ id: "p-w2" }],
      projectsError: null,
    })
  })

  test("a server that fails otherwise isn't signed out: the error shows", async () => {
    const { deps: broken } = deps({
      me: async () => {
        throw new ApiError(500, "internal", "Something went wrong")
      },
    })
    expect(await loadEditor("v1", broken, () => false)).toMatchObject({ signedOut: false, projectsError: "Something went wrong" })
  })

  test("a draft left 'uploading' by a closed editor is marked as interrupted, ready to send again", async () => {
    const { deps: interrupted } = deps({ getDraft: async () => ({ ...video, status: "uploading" }) })
    expect(await loadEditor("v1", interrupted, () => false)).toMatchObject({ kind: "loaded", interrupted: true })
  })

  test("a page closed before loading finished never creates an object URL that nobody revokes", async () => {
    let cancelled = false
    const { urls, deps: slow } = deps({
      getDraft: async () => {
        cancelled = true
        return video
      },
    })
    expect(await loadEditor("v1", slow, () => cancelled)).toBeNull()
    expect(urls).toEqual([])
  })
})

describe("loadEditor on a recording that was interrupted", () => {
  const recording = { ...video, status: "recording", video: null } as ReportDraft

  test("asks the background to recover it first, then opens what it made", async () => {
    let current = recording
    let asked = 0
    const { deps: recovers } = deps({
      getDraft: async () => current,
      recoverRecordings: async () => {
        asked++
        current = { ...video, endReason: "interrupted" } as ReportDraft
        return { recovered: ["v1"] }
      },
    })
    expect(await loadEditor("v1", recovers, () => false)).toMatchObject({ kind: "loaded", videoUrl: "blob:video", draft: { status: "editing" } })
    expect(asked).toBe(1)
  })

  test("with no room on disk to finish it, says so", async () => {
    const { deps: full } = deps({ getDraft: async () => ({ ...recording, error: NO_ROOM_ERROR }) })
    expect(await loadEditor("v1", full, () => false)).toEqual({ kind: "error", message: NO_ROOM_ERROR })
  })

  test("a recording still running, or a video never saved, reads as before", async () => {
    const { deps: running } = deps({ getDraft: async () => recording, recoverRecordings: async () => Promise.reject(new Error("no receiver")) })
    expect(await loadEditor("v1", running, () => false)).toEqual({
      kind: "error",
      message: "The recording is still running. Stop it from the BugBerry popup first.",
    })
    const { deps: lost } = deps({ getDraft: async () => ({ ...video, video: null }) as ReportDraft })
    expect(await loadEditor("v1", lost, () => false)).toEqual({
      kind: "error",
      message: "This recording's video wasn't saved. Delete the draft from the BugBerry popup.",
    })
  })

  test("a draft that is not recording asks nothing", async () => {
    let asked = 0
    const { deps: plain } = deps({ recoverRecordings: async () => ({ recovered: [asked++] }) })
    expect(await loadEditor("v1", plain, () => false)).toMatchObject({ kind: "loaded" })
    expect(asked).toBe(0)
  })
})

describe("blurRegion", () => {
  test("covers every pixel the rectangle touches and never reaches outside the image", () => {
    const size = { width: 100, height: 50 }
    expect(blurRegion({ x: 10.5, y: 4.5, width: 5, height: 5 }, size)).toEqual({ x: 10, y: 4, width: 6, height: 6 })
    expect(blurRegion({ x: -3, y: -3, width: 10, height: 10 }, size)).toEqual({ x: 0, y: 0, width: 7, height: 7 })
    expect(blurRegion({ x: 95.2, y: 40, width: 20, height: 20 }, size)).toEqual({ x: 95, y: 40, width: 5, height: 10 })
    expect(blurRegion({ x: 120, y: 0, width: 5, height: 5 }, size)).toBeNull()
  })
})

describe("loadEditor with a replay", () => {
  const replayDraft = async (replay: Blob): Promise<ReplayDraft> => ({
    ...video,
    id: "r1",
    captureType: "replay",
    replay,
    durationMs: 6_000,
    recordingStartedAt: 1_000,
    frames: [5_000],
  })
  const events = [
    { type: 4, timestamp: 1_000, data: {} },
    { type: 2, timestamp: 1_000, data: {} },
    { type: 5, timestamp: 6_000, data: { tag: "bugberry:frame", payload: { jpeg: "AAAA" } } },
  ]

  test("decodes the replay: its events and frames, no video and no image", async () => {
    const draft = await replayDraft(await encodeReplayMedia({ version: 1, events }))
    const { deps: replay, urls } = deps({ getDraft: async () => draft })
    const state = await loadEditor("r1", replay, () => false)
    expect(state).toMatchObject({ kind: "loaded", videoUrl: null, image: null })
    const loaded = state as Extract<typeof state, { kind: "loaded" }>
    expect(loaded.replay?.events).toHaveLength(3)
    expect(loaded.replay?.frames).toEqual([{ atMs: 5_000, jpeg: "AAAA" }])
    expect(urls).toEqual([])
  })

  test("a replay that can't be read says so", async () => {
    const draft = await replayDraft(new Blob(["not gzip"]))
    const { deps: broken } = deps({ getDraft: async () => draft })
    expect(await loadEditor("r1", broken, () => false)).toEqual({
      kind: "error",
      message: "This replay couldn't be read. Delete the draft from the BugBerry popup.",
    })
  })

  test("other drafts have no replay", async () => {
    const { deps: ok } = deps()
    expect(await loadEditor("v1", ok, () => false)).toMatchObject({ replay: null })
  })
})
