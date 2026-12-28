<script setup lang="ts">
import { oauthApi } from '~/api'
import { ApiError } from '~/api/http'
import ErrorState from '~/components/common/ErrorState.vue'
import LoadingRows from '~/components/common/LoadingRows.vue'
import UpstreamPicker from '~/components/common/UpstreamPicker.vue'
import ToolKindPicker from '~/components/common/ToolKindPicker.vue'
import RelativeTime from '~/components/common/RelativeTime.vue'
import { Alert } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Switch } from '~/components/ui/switch'
import { FEATURES } from '~/lib/features'
import { scopeLabel } from '~/lib/labels'
import type { ToolKind, ToolMode } from '#shared/api-types'

definePageMeta({ layout: 'auth-card' })
const { t } = useI18n()
useHead({ title: () => t('auth.consent.docTitle'), meta: [{ name: 'robots', content: 'noindex' }] })
const route = useRoute()
const { user } = useSessionUser()
const query = computed(() => {
  const q = new URLSearchParams()
  // Repeated keys (ba_param) are part of the signed query: keep every value, in order, or the signature no longer matches.
  for (const [k, v] of Object.entries(route.query)) {
    if (k === 'redirect') continue
    for (const item of Array.isArray(v) ? v : [v]) if (typeof item === 'string') q.append(k, item)
  }
  return `?${q.toString()}`
})
const { data: info, error, status, refresh } = useAsyncData('consent', () => oauthApi.consentInfo(query.value), { server: false })
const confirmed = ref(false)
const adminOn = ref(true)
const busy = ref(false)
const failure = ref('')
const done = computed(() => route.query.done as string | undefined)
// mcpwarden:admin appears only from phase 2 (FEATURES.consentAdminScope) and only if the server offers the scope.
const adminScope = computed(() => FEATURES.consentAdminScope ? info.value?.scopes.find(s => s.name === 'mcpwarden:admin') : undefined)
const required = computed(() => info.value?.scopes.filter(s => s.required && s.name !== 'mcpwarden:admin') ?? [])
const unknown = computed(() => info.value && !info.value.client.allowlisted)
const canAllow = computed(() => !unknown.value || confirmed.value)

const deviceName = ref('')
const TOOL_MODES = ['', 'direct', 'meta'] as const
const toolMode = ref<ToolMode | ''>('') // '' = account default
const upstreamIds = ref<string[] | null>(null) // null = all
const upstreamError = ref('')
const toolKinds = ref<ToolKind[] | null>(null) // null = all
const kindError = ref('')
const allowedTools = ref<Record<string, string[]> | null>(null) // null = all tools per upstream
function pruneAllowedTools(raw: Record<string, string[]> | null, ids: string[] | null, ups: Array<{ id: string }>): Record<string, string[]> | null {
  if (!raw) return null
  const own = new Set(ups.map(u => u.id))
  const active = ids ? new Set(ids) : own
  const out: Record<string, string[]> = {}
  for (const [id, list] of Object.entries(raw)) if (own.has(id) && active.has(id)) out[id] = [...list]
  return Object.keys(out).length ? out : null
}
// Prefill from an existing connection. IDs of deleted upstreams are dropped; a restriction that becomes empty stays one (never "all").
watch(info, (i) => {
  if (!i) return
  if (!deviceName.value) deviceName.value = i.suggestedDeviceName ?? ''
  toolMode.value = i.toolMode ?? ''
  upstreamIds.value = i.upstreamIds?.filter(id => i.upstreams.some(u => u.id === id)) ?? null
  toolKinds.value = i.toolKinds
  allowedTools.value = pruneAllowedTools(i.allowedTools, upstreamIds.value, i.upstreams)
}, { immediate: true })
watch(upstreamIds, () => { upstreamError.value = '' })
watch(toolKinds, () => { kindError.value = '' })
const modeLabel = (m: ToolMode | '') => m ? t(`settings.connections.mode_${m}`) : t('settings.connections.clientModeInherit', { mode: t(`settings.connections.mode_${info.value?.defaultToolMode ?? 'direct'}`) })
const modeDesc = (m: ToolMode | '') => t(`settings.connections.mode_${m || (info.value?.defaultToolMode ?? 'direct')}Desc`)

async function decide(accept: boolean) {
  failure.value = ''
  const hasUpstreams = !!info.value?.upstreams.length
  if (accept && toolKinds.value?.length === 0) kindError.value = t('common.toolKinds.pick')
  if (accept && hasUpstreams && upstreamIds.value?.length === 0) upstreamError.value = t('common.upstreamPicker.pick')
  if (accept && (kindError.value || upstreamError.value)) return
  busy.value = true
  try {
    const scopes = [...required.value.map(s => s.name), ...(adminScope.value && adminOn.value ? ['mcpwarden:admin'] : [])]
    if (accept) {
      // Fail closed: access is only granted once the chosen restrictions are stored. Without any upstream to choose from, an existing restriction stays untouched.
      try {
        const cleanedTools = pruneAllowedTools(allowedTools.value, upstreamIds.value, info.value?.upstreams ?? [])
        await oauthApi.consentDevice({
          deviceName: deviceName.value.trim() || null,
          toolMode: toolMode.value || null,
          toolKinds: toolKinds.value,
          ...(!hasUpstreams && upstreamIds.value ? {} : { upstreamIds: upstreamIds.value }),
          ...(!hasUpstreams && info.value?.allowedTools ? {} : { allowedTools: cleanedTools }),
        }, query.value)
      } catch (e) {
        failure.value = `${t('auth.consent.saveFailed')}${e instanceof ApiError ? ` (${e.message})` : ''}`
        return
      }
    }
    const r = await oauthApi.consent(accept, scopes, query.value)
    const target = r.redirectURI ?? r.url
    if (target) window.location.assign(target)
  } catch (e) { failure.value = e instanceof ApiError ? e.message : t('auth.consent.unexpectedError') } finally { busy.value = false }
}
</script>

<template>
  <div class="w-full max-w-[480px] rounded-lg border bg-card p-7 shadow-[0_1px_2px_rgba(0,0,0,0.05)]">
    <p v-if="done" role="status" class="text-[13px]">{{ done === 'granted' ? $t('auth.consent.granted') : $t('auth.consent.denied') }}</p>
    <LoadingRows v-else-if="status === 'pending' && !info" :rows="4" />
    <ErrorState v-else-if="error" :error="error" @retry="refresh()" />
    <div v-else-if="info" class="flex flex-col gap-5">
      <div class="flex items-center gap-3">
        <div class="flex size-11 shrink-0 items-center justify-center rounded-md bg-primary text-lg font-bold text-primary-foreground" aria-hidden="true">m</div>
        <div>
          <h1 class="text-lg font-semibold">{{ $t('auth.consent.title') }}</h1>
          <div class="text-[13px] text-muted-foreground">{{ $t('auth.consent.signedInAs', { email: user?.email }) }}</div>
        </div>
      </div>
      <Alert v-if="unknown" role="alert" class="border-warn-border bg-warn-bg text-warn-fg">
        <div class="font-semibold">{{ $t('auth.consent.unknownClient') }}</div>
        <dl class="mt-2 grid grid-cols-[90px_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-[13px]">
          <dt>{{ $t('auth.consent.name') }}</dt><dd class="font-medium">{{ info.client.name }}</dd>
          <dt>{{ $t('auth.consent.redirect') }}</dt>
          <dd class="mono text-xs">
            <template v-for="r in info.client.redirects" :key="r.uri"><div><strong>{{ r.host }}</strong><span class="opacity-80">{{ r.uri.slice(r.uri.indexOf(r.host) + r.host.length) }}</span></div></template>
          </dd>
          <dt>{{ $t('auth.consent.registered') }}</dt><dd><RelativeTime :value="info.client.registeredAt" />{{ info.client.viaDcr ? $t('auth.consent.viaDcr') : '' }}</dd>
        </dl>
        <p class="mt-2 text-[13px]">{{ $t('auth.consent.unverifiedName') }}</p>
      </Alert>
      <div v-else class="text-[13px]">
        <i18n-t keypath="auth.consent.wantsAccess" tag="span">
          <template #client><strong>{{ info.client.name }}</strong></template>
          <template #host><strong class="mono">{{ info.client.redirects[0]?.host }}</strong></template>
        </i18n-t>
      </div>
      <Alert v-if="info.loopback" role="alert" class="border-warn-border bg-warn-bg text-warn-fg text-[13px]">
        {{ $t('auth.consent.loopback') }}
      </Alert>
      <section :aria-label="$t('auth.consent.permissions')" class="flex flex-col gap-2">
        <h2 class="text-sm font-semibold">{{ $t('auth.consent.clientMay') }}</h2>
        <ul class="flex flex-col gap-2">
          <li v-for="s in required.filter(r => r.name === 'mcp:tools')" :key="s.name" class="flex flex-col gap-0.5 rounded-sm border bg-card px-3 py-2.5">
            <div class="flex items-center justify-between gap-2"><span class="font-medium">{{ scopeLabel(s.name) }}</span><code class="text-xs text-secondary-foreground">{{ s.name }}</code></div>
            <div class="text-[13px] text-secondary-foreground">{{ $t('auth.consent.useTools') }}</div>
          </li>
          <li v-if="adminScope" class="flex items-start justify-between gap-3 rounded-sm border border-input-strong bg-table-head px-3 py-2.5">
            <div>
              <div class="flex items-center gap-2"><label for="scope-admin" class="font-medium">{{ scopeLabel('mcpwarden:admin') }}</label><code class="text-xs text-secondary-foreground">mcpwarden:admin</code></div>
              <div class="text-[13px] text-secondary-foreground">{{ $t('auth.consent.adminDesc') }}</div>
            </div>
            <Switch id="scope-admin" v-model="adminOn" />
          </li>
        </ul>
        <p class="text-xs text-muted-foreground">{{ $t('auth.consent.stayLoggedIn') }}</p>
      </section>
      <fieldset class="flex min-w-0 flex-col gap-2">
        <legend class="mb-1 text-sm font-semibold">{{ $t('auth.consent.tools') }}</legend>
        <label v-for="m in TOOL_MODES" :key="m" class="flex cursor-pointer items-start gap-3 rounded-sm border px-3 py-2.5" :class="m === toolMode && 'border-primary bg-primary/10'">
          <input v-model="toolMode" type="radio" name="consent-tool-mode" :value="m" class="mt-0.5 size-[18px] shrink-0 accent-primary" :data-testid="`consent-mode-${m || 'default'}`">
          <span><span class="block text-sm font-medium">{{ modeLabel(m) }}</span><span class="block text-xs text-muted-foreground">{{ modeDesc(m) }}</span></span>
        </label>
      </fieldset>
      <ToolKindPicker v-model="toolKinds" :upstreams="info.upstreams" :upstream-ids="upstreamIds" :allowed-tools="allowedTools" id-prefix="consent-kind" :error="kindError" />
      <UpstreamPicker v-model="upstreamIds" v-model:allowed-tools="allowedTools" :kinds="toolKinds" :upstreams="info.upstreams" :legend="$t('common.upstreamPicker.legend')" id-prefix="consent-up" :error="upstreamError" tools-editable />
      <div class="flex flex-col gap-1.5">
        <label for="consent-device" class="text-sm font-medium">{{ $t('auth.consent.deviceLabel') }}</label>
        <input id="consent-device" v-model="deviceName" type="text" maxlength="64" autocomplete="off" class="h-11 rounded-md border bg-card px-3 text-sm" data-testid="consent-device">
        <p class="text-xs text-muted-foreground">{{ $t('auth.consent.deviceHint') }}</p>
      </div>
      <label v-if="unknown" class="flex min-h-11 cursor-pointer items-start gap-3 text-[13px]">
        <Checkbox v-model="confirmed" class="mt-0.5 size-5" :aria-label="$t('auth.consent.confirmWarning')" />
        <span>{{ $t('auth.consent.knowClient') }}</span>
      </label>
      <p v-if="failure" role="alert" class="text-sm text-destructive">{{ failure }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="outline" :disabled="busy" @click="decide(false)">{{ $t('auth.consent.deny') }}</Button>
        <Button :disabled="!canAllow || busy" @click="decide(true)">{{ $t('auth.consent.allow') }}</Button>
      </div>
      <p class="text-xs text-muted-foreground">{{ $t('auth.consent.revokeHint') }}</p>
    </div>
  </div>
</template>
