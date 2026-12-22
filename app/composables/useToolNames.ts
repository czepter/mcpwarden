import { shallowRef, watch } from 'vue'
import { meApi } from '~/api'
import type { UpstreamTool } from '~/lib/upstream-search'

let inflight: Promise<Map<string, UpstreamTool[]>> | null = null // components mounting together share one request

/** Tool names and kinds per upstream, loaded once when `wanted` first turns true. Empty while pending or after a failure. */
export function useToolNames(wanted: () => boolean) {
  const tools = shallowRef(new Map<string, UpstreamTool[]>())
  const loaded = shallowRef(false)
  let requested = false
  watch(wanted, async (on) => {
    if (!on || requested) return
    requested = true
    inflight ??= meApi.toolNames().then(r => new Map(r.items.map(i => [i.upstreamId, i.tools]))).finally(() => { inflight = null })
    try { tools.value = await inflight; loaded.value = true } catch { /* search by name only, no counts */ }
  }, { immediate: true })
  return { tools, loaded }
}
