import { MAX_RECORDING_MS, recordingByteBudget } from "@bugberry/shared"

export interface RecordingCaps {
  maxMs: number
  maxBytes: number
}

/**
 * Where a recording stops by itself. The recorder is never signed in: the agent passes the workspace's length as
 * `maxSeconds`, or else the server's public one applies. createUpload checks the workspace's own either way.
 */
export async function recordingCaps(server: string, fetcher: typeof fetch = fetch, maxSeconds?: number): Promise<RecordingCaps> {
  const response = await fetcher(`${server}/api/client-config`).catch(() => null)
  if (!response?.ok) throw new Error(`Couldn't reach BugBerry at ${server}. Check --server and your connection.`)
  const config = (await response.json()) as { maxUploadMb?: number; maxRecordingSeconds?: number | null }
  const seconds = maxSeconds ?? config.maxRecordingSeconds
  return {
    maxMs: seconds ? Math.min(seconds * 1000, MAX_RECORDING_MS) : MAX_RECORDING_MS,
    maxBytes: recordingByteBudget(config.maxUploadMb ?? 200),
  }
}
