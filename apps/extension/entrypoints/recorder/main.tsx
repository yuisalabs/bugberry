import "../../assets/style.css"
import { createRoot } from "react-dom/client"
import { browser } from "wxt/browser"
import { createIndexedDbChunkStore } from "../../lib/drafts/chunk-store"
import type { RecordingEndedNotice } from "../../lib/shared/messages"
import { createMediaDeps, createRecorderHandler } from "../../lib/recording/recorder-handler"
import { App } from "./App"

/** Firefox's recorder: the same handler as Chrome's offscreen document, in a window the reporter can see. */
const recorder = createRecorderHandler({
  chunks: createIndexedDbChunkStore(),
  ...createMediaDeps(),
  noticeEnded: (reason) => {
    const notice: RecordingEndedNotice = { type: "bugberry:recording-ended", reason }
    browser.runtime.sendMessage(notice).catch(() => {})
  },
})

const root = document.getElementById("root")
if (root) createRoot(root).render(<App handle={recorder.handle} />)
