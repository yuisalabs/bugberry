import { describe, expect, test } from "bun:test"
import { ApiError } from "../../lib/server/api"
import { DEFAULT_CAPTURE_PREFS } from "../../lib/capture/capture-prefs"
import {
  canDelete,
  canOpen,
  captureCopy,
  choiceOf,
  controlError,
  countText,
  draftLister,
  draftNote,
  isSignedOut,
  sendingDraftIds,
  recordingLabel,
  recordStartNote,
  replyResult,
  uncapturableNote,
} from "../../lib/drafts/popup"
import type { ReportDraft } from "../../lib/shared/types"
import { NO_ROOM_ERROR } from "../../lib/recording/interrupted"

const draft = (status: ReportDraft["status"]) => ({ id: "d1", status }) as ReportDraft
const recordingThis = { recording: true as const, draftId: "d1", tabId: 1, startedAt: 0 }

describe("draftNote and canDelete", () => {
  test("a recording draft cannot be deleted before the recording status is known", () => {
    expect(draftNote(draft("recording"), undefined)).toBe("(checking…)")
    expect(canDelete(draft("recording"), undefined)).toBe(false)
    expect(canDelete(draft("recording"), recordingThis)).toBe(false)
    expect(draftNote(draft("recording"), { recording: false })).toBe("(recording interrupted)")
    expect(canDelete(draft("recording"), { recording: false })).toBe(true)
  })

  test("an upload cut off by a closed editor says so", () => {
    expect(draftNote(draft("uploading"), { recording: false })).toBe("(upload interrupted)")
    expect(draftNote(draft("failed"), { recording: false })).toBe("(failed)")
    expect(draftNote(draft("editing"), { recording: false })).toBeNull()
  })

  test("a recording put back together after an interruption says so until it is sent", () => {
    const recovered = (status: ReportDraft["status"]) => ({ id: "d1", status, captureType: "video", endReason: "interrupted" }) as ReportDraft
    expect(draftNote(recovered("editing"), { recording: false })).toBe("(recovered)")
    expect(draftNote(recovered("failed"), { recording: false })).toBe("(failed)")
    expect(draftNote(recovered("uploading"), { recording: false })).toBe("(upload interrupted)")
    expect(draftNote(recovered("queued"), { recording: false })).toBe("(waiting for connection)")
    expect(draftNote(recovered("recording"), { recording: false })).toBe("(recording interrupted)")
  })
})

describe("a recording that found no room to finish", () => {
  const IDLE = { recording: false as const }
  const noRoom = { id: "d1", status: "recording", captureType: "video", video: null, error: NO_ROOM_ERROR } as ReportDraft
  const interrupted = { ...noRoom, error: null } as ReportDraft

  test("says there wasn't enough disk space", () => {
    expect(draftNote(noRoom, IDLE)).toBe("(not enough disk space)")
    expect(draftNote(interrupted, IDLE)).toBe("(recording interrupted)")
    expect(draftNote(noRoom, recordingThis)).toBe("(recording)")
  })

  test("can be opened, so the review asks for recovery again; other recording drafts can't", () => {
    expect(canOpen(noRoom, IDLE)).toBe(true)
    expect(canOpen(noRoom, recordingThis)).toBe(false)
    expect(canOpen(noRoom, undefined)).toBe(false)
    expect(canOpen({ ...interrupted, error: null } as ReportDraft, recordingThis)).toBe(false)
    expect(canOpen(interrupted, IDLE)).toBe(false)
    expect(canOpen(draft("editing"), IDLE)).toBe(true)
    expect(canDelete(noRoom, IDLE)).toBe(true)
  })
})

describe("draftLister", () => {
  const IDLE = { recording: false as const }
  const recording = (id: string, video: Blob | null = null) =>
    ({ id, status: "recording", captureType: "video", video }) as ReportDraft
  const editing = (id: string) => ({ id, status: "editing", captureType: "video", video: new Blob(["v"]) }) as ReportDraft

  function setup(lists: ReportDraft[][], chunks: Record<string, number> = {}, recover: () => Promise<unknown> = async () => ({ recovered: [] })) {
    const shown: string[][] = []
    let listed = 0
    let sent = 0
    const list = draftLister({
      list: async () => lists[Math.min(listed++, lists.length - 1)] as ReportDraft[],
      chunkCount: async (id) => chunks[id] ?? 0,
      recover: () => {
        sent++
        return recover()
      },
    })
    const show = (drafts: ReportDraft[]) => shown.push(drafts.map((d) => `${d.id}:${d.status}`))
    return { list: (live = IDLE as never) => list(Promise.resolve(live), show), shown, sent: () => sent }
  }

  test("with an interrupted recording, asks the background once and lists again after its answer", async () => {
    const { list, shown, sent } = setup([[recording("d1"), editing("d2")], [editing("d1"), editing("d2")]], { d1: 3 })
    await list()
    expect(sent()).toBe(1)
    expect(shown).toEqual([
      ["d1:recording", "d2:editing"],
      ["d1:editing", "d2:editing"],
    ])
  })

  test("a draft still recording after the answer is not asked for again while the popup is open", async () => {
    const { list, shown, sent } = setup([[recording("d1", new Blob(["v"]))]])
    await list()
    await list()
    expect(sent()).toBe(1)
    expect(shown).toHaveLength(3)
  })

  test("asks nothing when no recording was interrupted", async () => {
    const live = { recording: true as const, draftId: "d3", tabId: 1, startedAt: 0 }
    const { list, shown, sent } = setup([[editing("d1"), recording("d2"), recording("d3")]], { d3: 2 })
    await list(live as never)
    expect(sent()).toBe(0)
    expect(shown).toHaveLength(1)
  })

  test("when the background can't be asked, the first list stays", async () => {
    const { list, shown, sent } = setup([[recording("d1")], [editing("d1")]], { d1: 1 }, async () => {
      throw new Error("no receiver")
    })
    await list()
    expect(sent()).toBe(1)
    expect(shown).toEqual([["d1:recording"]])
  })

  test("when the list after the answer can't be read, the first list stays", async () => {
    let listed = 0
    const shown: string[][] = []
    const list = draftLister({
      list: async () => {
        if (listed++ > 0) throw new Error("The database connection is closing")
        return [recording("d1")]
      },
      chunkCount: async () => 1,
      recover: async () => ({ recovered: ["d1"] }),
    })
    await list(Promise.resolve(IDLE), (drafts) => shown.push(drafts.map((d) => `${d.id}:${d.status}`)))
    expect(shown).toEqual([["d1:recording"]])
  })
})

describe("queued drafts", () => {
  const IDLE = { recording: false as const }

  test("a queued draft waits for the connection", () => {
    expect(draftNote(draft("queued"), IDLE, false)).toBe("(waiting for connection)")
  })

  test("a queued draft the server refused waits for the server", () => {
    const refused = { ...draft("queued"), outbox: { lastError: "server" } } as ReportDraft
    expect(draftNote(refused, IDLE, false)).toBe("(waiting for the server)")
  })

  test("a draft being sent says so and can't be deleted", () => {
    expect(draftNote(draft("queued"), IDLE, true)).toBe("(sending…)")
    expect(draftNote(draft("uploading"), IDLE, true)).toBe("(sending…)")
    expect(canDelete(draft("queued"), IDLE, true)).toBe(false)
    expect(canDelete(draft("uploading"), IDLE, true)).toBe(false)
  })

  test("an idle queued draft can be deleted", () => {
    expect(canDelete(draft("queued"), IDLE, false)).toBe(true)
  })
})

describe("sendingDraftIds", () => {
  test("the drafts whose send lock is held", () => {
    expect(sendingDraftIds([{ name: "bugberry-draft-d1" }, { name: "other" }, {}, { name: "bugberry-draft-d2" }])).toEqual(["d1", "d2"])
  })
})

describe("replyResult", () => {
  test("a missing or malformed reply from the background is an error, not a crash", () => {
    expect(replyResult(undefined)).toEqual({ ok: false, error: "The extension didn't respond. Try again." })
    expect(replyResult({ nope: 1 })).toMatchObject({ ok: false })
    expect(replyResult({ ok: true, draftId: "d1" })).toEqual({ ok: true, draftId: "d1" })
    expect(replyResult({ ok: false, error: "No active tab" })).toEqual({ ok: false, error: "No active tab" })
  })
})

describe("isSignedOut", () => {
  test("only a 401 from the server means the session ended", () => {
    expect(isSignedOut(new ApiError(401, "unauthorized", "x"))).toBe(true)
    expect(isSignedOut(new ApiError(0, "network", "x"))).toBe(false)
    expect(isSignedOut(new ApiError(500, "internal", "x"))).toBe(false)
    expect(isSignedOut(new Error("x"))).toBe(false)
  })
})

describe("uncapturableNote", () => {
  test("the popup says so itself before closing for Select area", () => {
    expect(uncapturableNote("chrome://newtab/")).toBe("This page can't be captured. Open a regular web page (http/https).")
    expect(uncapturableNote(undefined)).toBe("This page can't be captured. Open a regular web page (http/https).")
    expect(uncapturableNote("https://app.kantor.test/checkout")).toBeNull()
  })
})

describe("recordStartNote", () => {
  test("a tab that can't be recorded is said in the popup; a screen can come from anywhere", () => {
    expect(recordStartNote("tab", "chrome://newtab/")).toBe("This page can't be recorded. Open a regular web page (http/https).")
    expect(recordStartNote("screen", "chrome://newtab/")).toBeNull()
    expect(recordStartNote("tab", "https://app.kantor.test/")).toBeNull()
  })
})

describe("popup copy", () => {
  test("screenshots", () => {
    expect(captureCopy({ kind: "screenshot", mode: "visible" }, null, true)).toEqual({
      caption: "Capture visible area",
      info: null,
      footer: "Console and network attached",
    })
    expect(captureCopy({ kind: "screenshot", mode: "area" }, null, true).caption).toBe("Select an area")
  })

  test("a tab, without and with a microphone", () => {
    expect(captureCopy({ kind: "record", source: "tab" }, null, true)).toEqual({
      caption: "Record this tab",
      info: "Only this tab is recorded. Other tabs and apps stay private.",
      footer: "Console and network attached",
    })
    expect(captureCopy({ kind: "record", source: "tab" }, "Realtek Audio", true).info).toBe(
      "Only this tab is recorded, with your voice from Realtek Audio. Other tabs and apps stay private.",
    )
  })

  test("a screen and a window", () => {
    expect(captureCopy({ kind: "record", source: "screen" }, null, true)).toEqual({
      caption: "Record your screen",
      info: "Your browser asks which screen to share. Logs come from this tab only.",
      footer: "Logs from this tab only",
    })
    expect(captureCopy({ kind: "record", source: "window" }, null, true)).toEqual({
      caption: "Record a window",
      info: "Your browser asks which window to share. Logs come from this tab only.",
      footer: "Logs from this tab only",
    })
  })

  test("a page without logs says so in the footer", () => {
    expect(captureCopy({ kind: "screenshot", mode: "visible" }, null, false).footer).toBe("Logs aren't available on this page")
    expect(captureCopy({ kind: "record", source: "screen" }, null, false).footer).toBe("Logs aren't available on this page")
  })

  test("what is being recorded", () => {
    expect(recordingLabel("tab", true)).toBe("Recording this tab")
    expect(recordingLabel("tab", false)).toBe("Recording another tab")
    expect(recordingLabel("screen", true)).toBe("Recording your screen")
    expect(recordingLabel("window", false)).toBe("Recording a window")
  })

  test("counts", () => {
    expect(countText(1, "error", "errors")).toBe("1 error")
    expect(countText(0, "error", "errors")).toBe("0 errors")
    expect(countText(9, "action", "actions")).toBe("9 actions")
  })

  test("the chosen row and tile", () => {
    expect(choiceOf(DEFAULT_CAPTURE_PREFS, true)).toEqual({ kind: "screenshot", mode: "visible" })
    expect(choiceOf({ ...DEFAULT_CAPTURE_PREFS, captureKind: "record", recordSource: "screen" }, true)).toEqual({ kind: "record", source: "screen" })
    expect(choiceOf({ ...DEFAULT_CAPTURE_PREFS, captureKind: "record", recordSource: "tab" }, false)).toEqual({ kind: "record", source: "window" })
  })
})

describe("controlError", () => {
  test("only a real failure is reported", () => {
    expect(controlError(undefined)).toBeNull()
    expect(controlError({ ok: true, draftId: "d" })).toBeNull()
    // Discard answers "cancelled": that is the recording thrown away, as asked.
    expect(controlError({ ok: false, code: "cancelled", error: "Discarded" })).toBeNull()
    expect(controlError({ ok: false, error: "No recording is running" })).toBe("No recording is running")
  })
})
