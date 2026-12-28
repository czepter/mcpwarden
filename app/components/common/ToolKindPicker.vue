<script setup lang="ts">
import { computed } from 'vue'
import { TOOL_KINDS, type ToolKind } from '#shared/api-types'
import { Checkbox } from '~/components/ui/checkbox'
import { useToolNames } from '~/composables/useToolNames'

/** Which tool kinds a client may use: `null` = all, otherwise exactly these (empty is rejected by the form). */
const props = defineProps<{ upstreams: Array<{ id: string }>, upstreamIds: string[] | null, allowedTools?: Record<string, string[]> | null, idPrefix: string, error?: string }>()
const model = defineModel<ToolKind[] | null>({ required: true })
const { tools, loaded } = useToolNames(() => true)
const counts = computed(() => {
  const out: Record<ToolKind, number> = { read: 0, write: 0, delete: 0, unknown: 0 }
  for (const u of props.upstreams) {
    if (props.upstreamIds && !props.upstreamIds.includes(u.id)) continue
    const allow = props.allowedTools?.[u.id]
    for (const t of tools.value.get(u.id) ?? []) {
      if (allow === undefined || allow.includes(t.name)) out[t.kind]++
    }
  }
  return out
})
const allowed = (k: ToolKind) => model.value === null || model.value.includes(k)
function toggle(kind: ToolKind, on: boolean | 'indeterminate') {
  const next = TOOL_KINDS.filter(k => (k === kind ? on === true : allowed(k)))
  model.value = next.length === TOOL_KINDS.length ? null : next
}
</script>

<template>
  <fieldset class="flex min-w-0 flex-col gap-2" :aria-describedby="error ? `${idPrefix}-hint ${idPrefix}-error` : `${idPrefix}-hint`">
    <legend class="mb-1 text-sm font-semibold">{{ $t('common.toolKinds.legend') }}</legend>
    <div class="grid grid-cols-2 gap-x-3">
      <label v-for="k in TOOL_KINDS" :key="k" class="flex min-h-11 cursor-pointer items-center gap-3 py-1">
        <Checkbox :id="`${idPrefix}-${k}`" class="size-5" :model-value="allowed(k)" @update:model-value="(v) => toggle(k, v)" />
        <span class="text-sm">{{ $t(`common.toolKinds.${k}`) }} <span v-if="loaded" class="tnum text-muted-foreground">({{ counts[k] }})</span></span>
      </label>
    </div>
    <p :id="`${idPrefix}-hint`" class="text-xs text-muted-foreground">{{ $t('common.toolKinds.hint') }}</p>
    <p v-if="error" :id="`${idPrefix}-error`" role="alert" class="text-sm text-destructive">{{ error }}</p>
  </fieldset>
</template>
