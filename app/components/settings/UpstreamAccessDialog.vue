<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import LoadingButton from '~/components/common/LoadingButton.vue'
import UpstreamPicker from '~/components/common/UpstreamPicker.vue'
import ToolKindPicker from '~/components/common/ToolKindPicker.vue'
import type { ToolKind } from '#shared/api-types'
import { Button } from '~/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '~/components/ui/dialog'

/** Edit which upstreams, tool kinds and individual tools a connected client may use. `save` performs the API call. */
const props = defineProps<{
  open: boolean
  subject: string
  initial: string[] | null
  initialKinds: ToolKind[] | null
  initialAllowedTools: Record<string, string[]> | null
  upstreams: Array<{ id: string, name: string, enabled?: boolean }>
  save: (ids: string[] | null, kinds: ToolKind[] | null, allowedTools: Record<string, string[]> | null) => Promise<unknown>
}>()
const emit = defineEmits<{ 'update:open': [boolean], saved: [] }>()
const { t } = useI18n()
const value = ref<string[] | null>(null)
const error = ref('')
const kinds = ref<ToolKind[] | null>(null)
const kindError = ref('')
const allowedTools = ref<Record<string, string[]> | null>(null)
const busy = ref(false)

function pruneAllowedTools(raw: Record<string, string[]> | null, upstreamIds: string[] | null): Record<string, string[]> | null {
  if (!raw) return null
  const own = new Set(props.upstreams.map(u => u.id))
  const active = upstreamIds ? new Set(upstreamIds) : own
  const out: Record<string, string[]> = {}
  for (const [id, list] of Object.entries(raw)) {
    if (own.has(id) && active.has(id)) out[id] = [...list]
  }
  return Object.keys(out).length ? out : null
}

// IDs of deleted upstreams are dropped: the server only accepts existing ones.
watch(() => props.open, (o) => {
  if (!o) return
  value.value = props.initial?.filter(i => props.upstreams.some(u => u.id === i)) ?? null
  kinds.value = props.initialKinds
  allowedTools.value = pruneAllowedTools(props.initialAllowedTools, value.value)
  error.value = ''
  kindError.value = ''
}, { immediate: true })
watch(kinds, () => { kindError.value = '' })
async function onSubmit() {
  error.value = value.value?.length === 0 ? t('common.upstreamPicker.pick') : ''
  kindError.value = kinds.value?.length === 0 ? t('common.toolKinds.pick') : ''
  if (error.value || kindError.value) return
  busy.value = true
  try {
    await props.save(value.value, kinds.value, pruneAllowedTools(allowedTools.value, value.value))
    toast.success(t('settings.connections.accessSaved', { name: props.subject }))
    emit('saved')
    emit('update:open', false)
  } catch { toast.error(t('settings.connections.accessFailed')) } finally { busy.value = false }
}
</script>

<template>
  <Dialog :open="open" @update:open="(v) => emit('update:open', v)">
    <DialogContent class="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
      <form class="flex flex-col gap-4" novalidate @submit.prevent="onSubmit">
        <DialogHeader><DialogTitle>{{ $t('settings.connections.accessTitle', { name: subject }) }}</DialogTitle><DialogDescription>{{ $t('settings.connections.accessDesc') }}</DialogDescription></DialogHeader>
        <ToolKindPicker v-model="kinds" :upstreams="upstreams" :upstream-ids="value" :allowed-tools="allowedTools" id-prefix="access-kind" :error="kindError" />
        <UpstreamPicker v-model="value" v-model:allowed-tools="allowedTools" :kinds="kinds" :upstreams="upstreams" :legend="$t('common.upstreamPicker.legend')" id-prefix="access" :error="error" tools-editable always-show-list />
        <DialogFooter>
          <Button type="button" variant="outline" @click="emit('update:open', false)">{{ $t('common.cancel') }}</Button>
          <LoadingButton type="submit" :busy="busy">{{ $t('common.save') }}</LoadingButton>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
