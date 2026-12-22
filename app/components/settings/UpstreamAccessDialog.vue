<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import LoadingButton from '~/components/common/LoadingButton.vue'
import UpstreamPicker from '~/components/common/UpstreamPicker.vue'
import { Button } from '~/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '~/components/ui/dialog'

/** Edit which upstreams a connected client may use. `save` performs the API call. */
const props = defineProps<{ open: boolean, subject: string, initial: string[] | null, upstreams: Array<{ id: string, name: string, enabled?: boolean }>, save: (ids: string[] | null) => Promise<unknown> }>()
const emit = defineEmits<{ 'update:open': [boolean], saved: [] }>()
const { t } = useI18n()
const value = ref<string[] | null>(null)
const error = ref('')
const busy = ref(false)
// IDs of deleted upstreams are dropped: the server only accepts existing ones.
watch(() => props.open, (o) => { if (o) { value.value = props.initial?.filter(i => props.upstreams.some(u => u.id === i)) ?? null; error.value = '' } }, { immediate: true })
async function onSubmit() {
  if (value.value?.length === 0) { error.value = t('common.upstreamPicker.pick'); return }
  error.value = ''; busy.value = true
  try { await props.save(value.value); toast.success(t('settings.connections.accessSaved', { name: props.subject })); emit('saved'); emit('update:open', false) } catch { toast.error(t('settings.connections.accessFailed')) } finally { busy.value = false }
}
</script>

<template>
  <Dialog :open="open" @update:open="(v) => emit('update:open', v)">
    <DialogContent class="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <form class="flex flex-col gap-4" novalidate @submit.prevent="onSubmit">
        <DialogHeader><DialogTitle>{{ $t('settings.connections.accessTitle', { name: subject }) }}</DialogTitle><DialogDescription>{{ $t('settings.connections.accessDesc') }}</DialogDescription></DialogHeader>
        <UpstreamPicker v-model="value" :upstreams="upstreams" :legend="$t('common.upstreamPicker.legend')" id-prefix="access" :error="error" />
        <DialogFooter>
          <Button type="button" variant="outline" @click="emit('update:open', false)">{{ $t('common.cancel') }}</Button>
          <LoadingButton type="submit" :busy="busy">{{ $t('common.save') }}</LoadingButton>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
