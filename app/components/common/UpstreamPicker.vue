<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ToolKind } from '#shared/api-types'
import { useToolNames } from '~/composables/useToolNames'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Input } from '~/components/ui/input'
import { kindLabel } from '~/lib/labels'
import { searchTerms, searchUpstreams } from '~/lib/upstream-search'

/** Which upstreams a client or token may use: `null` = all (also future ones), otherwise exactly these IDs. */
// `kinds`: allowed tool kinds of the client; the search only considers those tools.
const props = defineProps<{ upstreams: Array<{ id: string, name: string, enabled?: boolean }>, legend: string, idPrefix: string, error?: string, kinds?: ToolKind[] | null }>()
const model = defineModel<string[] | null>({ required: true })
const ids = computed(() => props.upstreams.map(u => u.id))
const picked = computed(() => new Set(model.value ?? []))
const count = computed(() => ids.value.filter(i => picked.value.has(i)).length)

const MAX_TOOLS_SHOWN = 3
const query = ref('')
const searching = computed(() => searchTerms(query.value).length > 0)
const listShown = () => model.value !== null && props.upstreams.length > 0
const { tools: toolNames } = useToolNames(listShown)
const results = computed(() => searchUpstreams(props.upstreams, toolNames.value, query.value, props.kinds))
watch(listShown, (shown) => { if (!shown) query.value = '' })

// While searching, the bulk buttons only touch the results; hidden upstreams keep their state.
function selectShown(on: boolean) {
  const shown = new Set(results.value.map(r => r.upstream.id))
  model.value = ids.value.filter(i => (shown.has(i) ? on : picked.value.has(i)))
}
// Switching "all" off starts with everything ticked, so that deselecting a few is easy.
function setAll(on: boolean | 'indeterminate') { model.value = on === true ? null : [...ids.value] }
function toggle(id: string, on: boolean | 'indeterminate') { model.value = ids.value.filter(i => (i === id ? on === true : picked.value.has(i))) }
</script>

<template>
  <fieldset class="flex min-w-0 flex-col gap-2" :aria-describedby="error ? `${idPrefix}-error` : undefined">
    <legend class="mb-1 text-sm font-semibold">{{ legend }}</legend>
    <p v-if="!upstreams.length && model === null" class="text-[13px] text-muted-foreground">{{ $t('common.upstreamPicker.none') }}</p>
    <template v-else>
      <label class="flex min-h-11 cursor-pointer items-start gap-3 py-1">
        <Checkbox :id="`${idPrefix}-all`" class="mt-0.5 size-5" :model-value="model === null" @update:model-value="setAll" />
        <span><span class="block text-sm">{{ $t('common.upstreamPicker.all') }}</span><span class="block text-xs text-muted-foreground">{{ $t('common.upstreamPicker.allHint') }}</span></span>
      </label>
      <p v-if="model !== null && !upstreams.length" class="text-[13px] text-muted-foreground">{{ $t('common.upstreamPicker.none') }}</p>
      <template v-else-if="model !== null">
        <div class="flex flex-wrap items-center gap-2">
          <span class="mr-auto text-xs text-muted-foreground" role="status">{{ $t('common.upstreamPicker.count', { n: count, total: upstreams.length }) }}</span>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" :disabled="!results.length" @click="selectShown(true)">{{ $t(searching ? 'common.upstreamPicker.selectMatches' : 'common.upstreamPicker.selectAll') }}</Button>
            <Button type="button" variant="outline" size="sm" :disabled="!results.length" @click="selectShown(false)">{{ $t(searching ? 'common.upstreamPicker.deselectMatches' : 'common.upstreamPicker.selectNone') }}</Button>
          </div>
        </div>
        <Input v-model="query" type="search" autocomplete="off" :aria-label="$t('common.upstreamPicker.search')" :placeholder="$t('common.upstreamPicker.search')" data-testid="upstream-search" @keydown.enter.prevent />
        <p v-if="!results.length" class="text-[13px] text-muted-foreground" role="status">{{ $t('common.upstreamPicker.noMatches') }}</p>
        <ul v-else class="max-h-60 overflow-y-auto overscroll-contain rounded-md border" data-testid="upstream-list">
          <li v-for="{ upstream: u, tools } in results" :key="u.id">
            <label class="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1.5 hover:bg-accent">
              <Checkbox :id="`${idPrefix}-${u.id}`" class="size-5" :model-value="picked.has(u.id)" @update:model-value="(v) => toggle(u.id, v)" />
              <span class="min-w-0 flex-1">
                <span class="block text-sm break-words">{{ u.name }}</span>
                <span v-for="tool in tools.slice(0, MAX_TOOLS_SHOWN)" :key="tool.name" class="block text-xs text-muted-foreground"><span class="mono break-all">{{ tool.name }}</span> · {{ kindLabel(tool.kind) }}</span>
                <span v-if="tools.length > MAX_TOOLS_SHOWN" class="block text-xs text-muted-foreground">{{ $t('common.upstreamPicker.moreTools', { n: tools.length - MAX_TOOLS_SHOWN }) }}</span>
              </span>
              <span v-if="u.enabled === false" class="text-xs text-muted-foreground">{{ $t('common.upstreamPicker.disabled') }}</span>
            </label>
          </li>
        </ul>
      </template>
    </template>
    <p v-if="error" :id="`${idPrefix}-error`" role="alert" class="text-sm text-destructive">{{ error }}</p>
  </fieldset>
</template>
