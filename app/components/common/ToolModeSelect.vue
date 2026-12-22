<script setup lang="ts">
import { toast } from 'vue-sonner'
import type { ToolMode } from '#shared/api-types'

/** Tool mode of one connection; the empty option inherits the account default. */
const props = defineProps<{ value: ToolMode | null, accountDefault: ToolMode | undefined, name: string, save: (mode: ToolMode | null) => Promise<unknown> }>()
const { t } = useI18n()
const mode = ref<ToolMode | null>(props.value)
watch(() => props.value, (v) => { mode.value = v })
const busy = ref(false)
// Optimistic: the choice shows at once and snaps back if the server refuses.
async function change(e: Event) {
  const next = ((e.target as HTMLSelectElement).value || null) as ToolMode | null
  const prev = mode.value
  mode.value = next; busy.value = true
  try {
    await props.save(next)
    toast.success(t('settings.connections.clientModeSaved', { name: props.name }))
  } catch { mode.value = prev; toast.error(t('settings.connections.modeFailed')) } finally { busy.value = false }
}
</script>

<template>
  <select class="h-9 rounded-md border bg-background px-2 text-[13px]" :value="mode ?? ''" :disabled="busy" :aria-label="$t('settings.connections.clientModeLabel', { name })" data-testid="client-mode" @change="change">
    <option value="">{{ accountDefault ? $t('settings.connections.clientModeInherit', { mode: $t(`settings.connections.mode_${accountDefault}`) }) : $t('settings.connections.clientModeDefault') }}</option>
    <option value="direct">{{ $t('settings.connections.mode_direct') }}</option>
    <option value="meta">{{ $t('settings.connections.mode_meta') }}</option>
  </select>
</template>
