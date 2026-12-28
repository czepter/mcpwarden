<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, ChevronUp } from '@lucide/vue'
import type { ToolKind } from '#shared/api-types'
import { useToolNames } from '~/composables/useToolNames'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Input } from '~/components/ui/input'
import { kindLabel } from '~/lib/labels'
import { searchTerms, searchUpstreams } from '~/lib/upstream-search'

/** Which upstreams (and optionally which individual tools per upstream) a client or token may use: `null` = all (also future ones), otherwise exactly these IDs. */
// `kinds`: allowed tool kinds of the client; the search and per-upstream tool lists only consider those tools.
const props = defineProps<{
  upstreams: Array<{ id: string, name: string, enabled?: boolean }>
  legend: string
  idPrefix: string
  error?: string
  kinds?: ToolKind[] | null
  toolsEditable?: boolean
  alwaysShowList?: boolean
}>()
const model = defineModel<string[] | null>({ required: true })
const allowedTools = defineModel<Record<string, string[]> | null>('allowedTools', { default: null })
const { t } = useI18n()
const ids = computed(() => props.upstreams.map(u => u.id))
const picked = computed(() => new Set(model.value ?? []))
const count = computed(() => ids.value.filter(i => picked.value.has(i)).length)

const MAX_TOOLS_SHOWN = 3
const query = ref('')
const searching = computed(() => searchTerms(query.value).length > 0)
const showToolsWhileAll = ref(false)
watch(() => allowedTools.value, (v) => { if (v && Object.keys(v).length) showToolsWhileAll.value = true }, { immediate: true })
const listShown = () => props.upstreams.length > 0 && (model.value !== null || (!!props.toolsEditable && (!!props.alwaysShowList || showToolsWhileAll.value)))
const { tools: toolNames, loaded: toolsLoaded } = useToolNames(listShown)
const results = computed(() => searchUpstreams(props.upstreams, toolNames.value, query.value, props.kinds))
watch(listShown, (shown) => { if (!shown) query.value = '' })

const expanded = ref(new Set<string>())
const toolQueries = ref<Record<string, string>>({})

// While searching, the bulk buttons only touch the results; hidden upstreams keep their state.
function selectShown(on: boolean) {
  const shown = new Set(results.value.map(r => r.upstream.id))
  model.value = ids.value.filter(i => (shown.has(i) ? on : picked.value.has(i)))
}
// Switching "all" off starts with everything ticked, so that deselecting a few is easy.
function setAll(on: boolean | 'indeterminate') { model.value = on === true ? null : [...ids.value] }
function toggle(id: string, on: boolean | 'indeterminate') { model.value = ids.value.filter(i => (i === id ? on === true : picked.value.has(i))) }

const upstreamIncluded = (id: string) => model.value === null || picked.value.has(id)
const visibleToolsOf = (id: string) => {
  const all = toolNames.value.get(id) ?? []
  return props.kinds ? all.filter(tool => props.kinds!.includes(tool.kind)) : all
}
const canExpandTools = (id: string) => !!props.toolsEditable && upstreamIncluded(id) && visibleToolsOf(id).length > 0
function filteredToolsOf(id: string) {
  const vis = visibleToolsOf(id)
  const terms = searchTerms(toolQueries.value[id] ?? '')
  if (!terms.length) return vis
  return vis.filter((tool) => {
    const n = tool.name.toLowerCase().replace(/[_-]/g, ' ')
    return terms.every(term => n.includes(term))
  })
}
const isToolRestricted = (id: string) => allowedTools.value?.[id] !== undefined
const isToolAllowed = (id: string, toolName: string) => {
  const list = allowedTools.value?.[id]
  return list === undefined || list.includes(toolName)
}
function selectedToolCount(id: string) {
  const vis = visibleToolsOf(id)
  const list = allowedTools.value?.[id]
  if (list === undefined) return vis.length
  const set = new Set(list)
  return vis.filter(tool => set.has(tool.name)).length
}
function toolSummaryLabel(id: string) {
  const total = visibleToolsOf(id).length
  if (!isToolRestricted(id)) return t('common.upstreamPicker.toolsAll', { n: total })
  return t('common.upstreamPicker.toolsSelected', { n: selectedToolCount(id), total })
}
function toggleExpand(id: string) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}
function setUpstreamTools(id: string, nextNames: string[] | null) {
  const vis = visibleToolsOf(id).map(tool => tool.name)
  const cur = { ...(allowedTools.value ?? {}) }
  if (nextNames === null || (vis.length > 0 && vis.every(n => nextNames.includes(n)))) {
    Reflect.deleteProperty(cur, id)
  } else {
    cur[id] = [...new Set(nextNames)].sort((a, b) => a.localeCompare(b))
  }
  allowedTools.value = Object.keys(cur).length ? cur : null
}
function toggleTool(id: string, toolName: string, on: boolean | 'indeterminate') {
  const vis = visibleToolsOf(id).map(tool => tool.name)
  const cur = allowedTools.value?.[id]
  const set = new Set(cur === undefined ? vis : cur)
  if (on === true) set.add(toolName)
  else set.delete(toolName)
  setUpstreamTools(id, [...set])
}
function selectTools(id: string, on: boolean) {
  const shown = filteredToolsOf(id).map(tool => tool.name)
  const vis = visibleToolsOf(id).map(tool => tool.name)
  if (shown.length === vis.length) {
    setUpstreamTools(id, on ? null : [])
    return
  }
  const cur = allowedTools.value?.[id]
  const set = new Set(cur === undefined ? vis : cur)
  for (const n of shown) {
    if (on) set.add(n)
    else set.delete(n)
  }
  setUpstreamTools(id, [...set])
}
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
      <div v-if="model === null && toolsEditable && !alwaysShowList && upstreams.length" class="flex items-center">
        <Button type="button" variant="outline" size="sm" data-testid="toggle-tools-when-all" @click="showToolsWhileAll = !showToolsWhileAll">
          {{ $t(showToolsWhileAll ? 'common.upstreamPicker.toolsRestrictHide' : 'common.upstreamPicker.toolsRestrict') }}
        </Button>
      </div>
      <p v-if="model !== null && !upstreams.length" class="text-[13px] text-muted-foreground">{{ $t('common.upstreamPicker.none') }}</p>
      <template v-else-if="listShown()">
        <div v-if="model !== null" class="flex flex-wrap items-center gap-2">
          <span class="mr-auto text-xs text-muted-foreground" role="status">{{ $t('common.upstreamPicker.count', { n: count, total: upstreams.length }) }}</span>
          <div class="flex gap-2">
            <Button type="button" variant="outline" size="sm" :disabled="!results.length" @click="selectShown(true)">{{ $t(searching ? 'common.upstreamPicker.selectMatches' : 'common.upstreamPicker.selectAll') }}</Button>
            <Button type="button" variant="outline" size="sm" :disabled="!results.length" @click="selectShown(false)">{{ $t(searching ? 'common.upstreamPicker.deselectMatches' : 'common.upstreamPicker.selectNone') }}</Button>
          </div>
        </div>
        <Input v-model="query" type="search" autocomplete="off" :aria-label="$t('common.upstreamPicker.search')" :placeholder="$t('common.upstreamPicker.search')" data-testid="upstream-search" @keydown.enter.prevent />
        <p v-if="!results.length" class="text-[13px] text-muted-foreground" role="status">{{ $t('common.upstreamPicker.noMatches') }}</p>
        <ul v-else class="max-h-72 overflow-y-auto overscroll-contain rounded-md border" data-testid="upstream-list">
          <li v-for="{ upstream: u, tools } in results" :key="u.id" class="border-b last:border-b-0">
            <div class="flex min-h-11 items-center gap-2 px-3 py-1.5 hover:bg-accent">
              <label v-if="model !== null" class="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                <Checkbox :id="`${idPrefix}-${u.id}`" class="size-5 shrink-0" :model-value="picked.has(u.id)" @update:model-value="(v) => toggle(u.id, v)" />
                <span class="min-w-0 flex-1">
                  <span class="block text-sm break-words">{{ u.name }}</span>
                  <span v-for="tool in tools.slice(0, MAX_TOOLS_SHOWN)" :key="tool.name" class="block text-xs text-muted-foreground"><span class="mono break-all">{{ tool.name }}</span> · {{ kindLabel(tool.kind) }}</span>
                  <span v-if="tools.length > MAX_TOOLS_SHOWN" class="block text-xs text-muted-foreground">{{ $t('common.upstreamPicker.moreTools', { n: tools.length - MAX_TOOLS_SHOWN }) }}</span>
                </span>
                <span v-if="u.enabled === false" class="text-xs text-muted-foreground">{{ $t('common.upstreamPicker.disabled') }}</span>
              </label>
              <div v-else class="min-w-0 flex-1 py-1">
                <span class="block text-sm break-words">{{ u.name }}<span v-if="u.enabled === false" class="ml-1.5 text-xs text-muted-foreground">({{ $t('common.upstreamPicker.disabled') }})</span></span>
                <span v-for="tool in tools.slice(0, MAX_TOOLS_SHOWN)" :key="tool.name" class="block text-xs text-muted-foreground"><span class="mono break-all">{{ tool.name }}</span> · {{ kindLabel(tool.kind) }}</span>
                <span v-if="tools.length > MAX_TOOLS_SHOWN" class="block text-xs text-muted-foreground">{{ $t('common.upstreamPicker.moreTools', { n: tools.length - MAX_TOOLS_SHOWN }) }}</span>
              </div>
              <button
                v-if="canExpandTools(u.id)"
                type="button"
                class="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-sm px-2 text-xs hover:bg-background"
                :class="isToolRestricted(u.id) ? 'font-medium text-primary' : 'text-muted-foreground'"
                :aria-expanded="expanded.has(u.id)"
                :aria-controls="`${idPrefix}-tools-${u.id}`"
                :aria-label="$t('common.upstreamPicker.toolsToggleAria', { name: u.name, summary: toolSummaryLabel(u.id) })"
                :data-testid="`expand-tools-${u.id}`"
                @click="toggleExpand(u.id)"
              >
                <span class="tnum">{{ toolSummaryLabel(u.id) }}</span>
                <ChevronUp v-if="expanded.has(u.id)" class="size-3.5" aria-hidden="true" />
                <ChevronDown v-else class="size-3.5" aria-hidden="true" />
              </button>
              <span v-else-if="toolsEditable && toolsLoaded && upstreamIncluded(u.id)" class="shrink-0 px-2 text-xs text-muted-foreground">{{ $t('common.upstreamPicker.toolsNoneLoaded') }}</span>
            </div>
            <div v-if="expanded.has(u.id) && canExpandTools(u.id)" :id="`${idPrefix}-tools-${u.id}`" class="flex flex-col gap-2 border-t bg-muted/30 px-3 py-2.5" :data-testid="`tool-list-${u.id}`">
              <div class="flex flex-wrap items-center gap-2">
                <Input
                  v-if="visibleToolsOf(u.id).length > 6"
                  v-model="toolQueries[u.id]"
                  type="search"
                  autocomplete="off"
                  class="h-8 min-w-36 flex-1 text-xs"
                  :aria-label="$t('common.upstreamPicker.toolsFilter', { name: u.name })"
                  :placeholder="$t('common.upstreamPicker.toolsFilterPlaceholder')"
                  @keydown.enter.prevent
                />
                <div class="ml-auto flex gap-1.5">
                  <Button type="button" variant="outline" size="sm" class="h-8 px-2.5 text-xs" :disabled="!filteredToolsOf(u.id).length" @click="selectTools(u.id, true)">{{ $t('common.upstreamPicker.toolsAllBtn') }}</Button>
                  <Button type="button" variant="outline" size="sm" class="h-8 px-2.5 text-xs" :disabled="!filteredToolsOf(u.id).length" @click="selectTools(u.id, false)">{{ $t('common.upstreamPicker.toolsNoneBtn') }}</Button>
                </div>
              </div>
              <p v-if="!filteredToolsOf(u.id).length" class="text-xs text-muted-foreground" role="status">{{ $t('common.upstreamPicker.toolsNoMatches') }}</p>
              <ul v-else class="flex max-h-52 flex-col overflow-y-auto overscroll-contain">
                <li v-for="tool in filteredToolsOf(u.id)" :key="tool.name">
                  <label class="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1 hover:bg-accent">
                    <Checkbox :id="`${idPrefix}-tool-${u.id}-${tool.name}`" class="size-4 shrink-0" :model-value="isToolAllowed(u.id, tool.name)" @update:model-value="(v) => toggleTool(u.id, tool.name, v)" />
                    <span class="min-w-0 flex-1 text-xs"><span class="mono break-all text-foreground">{{ tool.name }}</span><span class="text-muted-foreground"> · {{ kindLabel(tool.kind) }}</span></span>
                  </label>
                </li>
              </ul>
            </div>
          </li>
        </ul>
      </template>
    </template>
    <p v-if="error" :id="`${idPrefix}-error`" role="alert" class="text-sm text-destructive">{{ error }}</p>
  </fieldset>
</template>
