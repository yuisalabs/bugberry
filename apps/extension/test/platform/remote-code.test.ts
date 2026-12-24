import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { remoteScripts, withoutRemoteLoader } from "../../lib/platform/remote-code"

const player = fileURLToPath(new URL("../../../../packages/player/package.json", import.meta.url))
const manifest = Bun.resolveSync("video.js/package.json", player)
const source = readFileSync(manifest.replace(/package\.json$/, "dist/video.es.js"), "utf8")

describe("withoutRemoteLoader", () => {
  test("the installed video.js no longer loads a script from its CDN, and still parses", () => {
    expect(remoteScripts(source)).toEqual(["https://vjs.zencdn.net/vttjs/0.14.1/vtt.min.js"])
    const cut = withoutRemoteLoader(source)
    expect(remoteScripts(cut)).toEqual([])
    expect(cut).not.toContain("createElement('script')")
    expect(source.length - cut.length).toBeLessThan(2000)
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(cut)).not.toThrow()
  })
})

describe("remoteScripts", () => {
  test("finds a script's address, with or without a query", () => {
    expect(remoteScripts('a="https://cdn.test/x.js";b=`http://cdn.test/y.mjs?v=1`')).toEqual(["https://cdn.test/x.js", "http://cdn.test/y.mjs"])
  })

  test("leaves pages and local chunks alone", () => {
    expect(remoteScripts('"https://github.com/videojs/video.js/issues/2617";import("./trim-video.js")')).toEqual([])
  })
})
