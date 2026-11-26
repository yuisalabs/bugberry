import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test"
import type { MessageListenerDeps } from "../../entrypoints/background/on-message"

const ID = "okfoeiknimknnemlonocaimclfnahiop"
const ORIGIN = `chrome-extension://${ID}/`

type Listener = (message: unknown, sender: unknown, sendResponse: (reply: unknown) => void) => true | undefined

let createMessageListener: (deps: MessageListenerDeps) => Listener

beforeAll(async () => {
  ;(globalThis as { __BUGBERRY_RECORDER_BUILD__?: boolean }).__BUGBERRY_RECORDER_BUILD__ = false
  mock.module("wxt/browser", () => ({ browser: { runtime: { id: ID } } }))
  createMessageListener = (await import("../../entrypoints/background/on-message")).createMessageListener as unknown as typeof createMessageListener
})

// Outside the extension `browser` is undefined; the other test files see it that way again.
afterAll(() => {
  mock.module("wxt/browser", () => ({ browser: undefined }))
})

function listener() {
  const recoverInterrupted = mock(async () => ({ recovered: ["d1"] }))
  const deps = { recordings: { recoverInterrupted }, extensionOrigin: ORIGIN } as unknown as MessageListenerDeps
  return { listen: createMessageListener(deps), recoverInterrupted }
}

async function send(sender: unknown) {
  const { listen, recoverInterrupted } = listener()
  let answer: unknown
  const replied = new Promise<void>((resolve) => {
    const kept = listen({ type: "bugberry:recover-recordings" }, sender, (reply) => {
      answer = reply
      resolve()
    })
    if (kept !== true) resolve()
  })
  await replied
  return { answer, recoverInterrupted }
}

describe("bugberry:recover-recordings", () => {
  test("the popup is answered, and drafts that found no room are tried again", async () => {
    const { answer, recoverInterrupted } = await send({ id: ID, url: `${ORIGIN}popup.html` })
    expect(answer).toEqual({ recovered: ["d1"] })
    expect(recoverInterrupted).toHaveBeenCalledWith({ retryNoRoom: true })
  })

  test("the review is answered, in a tab of its own or over a page", async () => {
    for (const sender of [
      { id: ID, url: `${ORIGIN}review.html?draft=d1`, tab: { id: 4 } },
      { id: ID, url: `${ORIGIN}review.html?draft=d1&embedded=1`, tab: { id: 9 } },
    ]) {
      const { answer, recoverInterrupted } = await send(sender)
      expect(answer).toEqual({ recovered: ["d1"] })
      expect(recoverInterrupted).toHaveBeenCalledWith({ retryNoRoom: true })
    }
  })

  test("a content script or a web page is not answered", async () => {
    for (const sender of [
      { id: ID, url: "https://shop.example/checkout", tab: { id: 4 } },
      { url: "https://shop.example/checkout", tab: { id: 4 } },
      { id: "otherextensionid", url: "chrome-extension://otherextensionid/review.html" },
    ]) {
      const { answer, recoverInterrupted } = await send(sender)
      expect(answer).toBeUndefined()
      expect(recoverInterrupted).not.toHaveBeenCalled()
    }
  })
})
