import type { WxtViteConfig } from "wxt"

/** Vite's own plugin type, through WXT: vite is not a dependency here. */
type Plugin = Extract<NonNullable<WxtViteConfig["plugins"]>[number], { name: string }>

/** video.js's fallback that loads vtt.js from its CDN. It never runs, as vtt.js is bundled. */
const VTT_LOADER = /const script = document\$1\.createElement\('script'\);[\s\S]*?\.appendChild\(script\);/

export function withoutRemoteLoader(source: string): string {
  return source.replace(VTT_LOADER, "this.trigger('vttjserror');")
}

/** The addresses of remotely hosted scripts named in the code. */
export function remoteScripts(code: string): string[] {
  return code.match(/https?:\/\/[^\s"'`?#]+\.m?js(?=["'`?#])/g) ?? []
}

/** The Chrome Web Store removes a Manifest V3 extension that names a remote script, even in code that never runs. */
export function noRemoteCode(): Plugin {
  return {
    name: "bugberry:no-remote-code",
    apply: "build",
    transform(code, id) {
      if (/\/video\.js\/dist\/video\.es\.js/.test(id.replaceAll("\\", "/"))) return { code: withoutRemoteLoader(code), map: null }
    },
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        const found = file.type === "chunk" ? remoteScripts(file.code) : []
        if (found.length > 0) this.error(`${file.fileName} names a remotely hosted script: ${found.join(", ")}`)
      }
    },
  }
}
