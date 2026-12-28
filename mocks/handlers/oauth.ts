import type { ConsentDeviceInput, ConsentInfo } from '#shared/api-types'
import { getState, save, scenario } from '../state'
import { body, err, json, noContent, normalizeAllowedTools, route, validKinds } from '../util'
import { huge } from './upstreams'

const ownUpstreams = () => (scenario() === 'empty' ? [] : scenario() === 'huge' ? huge() : getState().upstreams)

export const oauthHandlers = [
  route('get', '/api/oauth/consent-info', ({ request }) => {
    const u = new URL(request.url)
    const id = u.searchParams.get('client_id') ?? 'agent-x'
    if (u.searchParams.get('sig') === 'bad' || id === 'bad-sig') return err(400, 'invalid_consent_query', 'Die Anfrage ist nicht gültig oder abgelaufen.')
    const known = id === 'claude-code'
    const loopback = id === 'agent-loopback'
    const info: ConsentInfo = {
      client: {
        id, name: known ? 'Claude Code' : loopback ? 'Lokaler Agent' : 'agent.example.org',
        redirects: [loopback ? { uri: 'http://localhost:8123/cb', host: 'localhost', kind: 'loopback', loopback: true } : known ? { uri: 'http://localhost:33418/callback', host: 'localhost', kind: 'loopback', loopback: true } : { uri: 'https://agent.example.org/oauth/cb', host: 'agent.example.org', kind: 'web', loopback: false }],
        allowlisted: known, registeredAt: new Date(Date.now() - 120_000).toISOString(), viaDcr: true,
      },
      // Client 'agent-admin': phase 2 server that already offers the admin scope (the UI hides it until then).
      scopes: [{ name: 'mcp:tools', required: true }, { name: 'openid', required: true }, { name: 'offline_access', required: true }, ...(id === 'agent-admin' ? [{ name: 'mcpwarden:admin', required: false }] : [])],
      resource: 'https://mcp.example.test/mcp', loopback: known || loopback,
      suggestedDeviceName: 'Mac · Safari',
      upstreams: ownUpstreams().map(u => ({ id: u.id, name: u.name, slug: u.slug, enabled: u.enabled })).sort((a, b) => a.name.localeCompare(b.name)),
      toolMode: getState().connections.find(c => c.clientId === id)?.toolMode ?? null,
      upstreamIds: getState().connections.find(c => c.clientId === id)?.upstreamIds ?? null,
      toolKinds: getState().connections.find(c => c.clientId === id)?.toolKinds ?? null,
      allowedTools: getState().connections.find(c => c.clientId === id)?.allowedTools ?? null,
      defaultToolMode: getState().toolMode ?? 'direct',
    }
    return json(info)
  }),
  // Device grant (RFC 8628 verification). Codes: ZZZZZZZZ invalid, EEEEEEEE expired, OOOOOOOO claimed by another account; anything else is pending.
  route('get', '/api/auth/device', ({ request }) => {
    const c = new URL(request.url).searchParams.get('user_code') ?? ''
    if (c === 'ZZZZZZZZ') return json({ error: 'invalid_request', error_description: 'Invalid user code' }, 400)
    if (c === 'EEEEEEEE') return json({ error: 'expired_token', error_description: 'User code has expired' }, 400)
    if (c === 'OOOOOOOO') return json({ user_code: c, status: 'pending' })
    return json({ user_code: c, status: 'pending', client_id: 'mcpwarden-cli', scope: 'openid offline_access mcp:tools', resource: 'https://mcp.example.test/mcp' })
  }),
  route('post', '/api/auth/device/approve', () => json({ success: true })),
  route('post', '/api/auth/device/deny', () => json({ success: true })),
  // Client 'agent-savefail': storing the settings fails, so the page must not grant access.
  route('post', '/api/oauth/consent-device', async ({ request }) => {
    const b = await body<ConsentDeviceInput>(request)
    const id = new URLSearchParams(b.oauth_query).get('client_id')
    if (id === 'agent-savefail') return err(500, 'internal', 'Interner Fehler im Mock.')
    const ids = b.upstreamIds
    if (ids && (!ids.length || ids.some(i => !ownUpstreams().some(u => u.id === i)))) return err(400, 'invalid_upstreams', 'Unbekannter Upstream.', 'upstreamIds')
    if (b.toolKinds !== undefined && !validKinds(b.toolKinds)) return err(422, 'validation', 'Unbekannte Aktion.', 'toolKinds')
    let allowedTools: Record<string, string[]> | null | undefined
    if (b.allowedTools !== undefined) {
      const checked = normalizeAllowedTools(b.allowedTools, new Set(ownUpstreams().map(u => u.id)))
      if (!checked.ok) return err(checked.status, checked.code, 'Ungültige Tool-Auswahl.', 'allowedTools')
      allowedTools = checked.value
    }
    const c = getState().connections.find(x => x.clientId === id)
    if (c) {
      if (b.toolKinds !== undefined) c.toolKinds = b.toolKinds
      if (b.toolMode !== undefined) c.toolMode = b.toolMode
      if (ids !== undefined) c.upstreamIds = ids
      if (allowedTools !== undefined) c.allowedTools = allowedTools
      save()
    }
    return noContent()
  }),
  route('post', '/api/auth/oauth2/consent', async ({ request }) => {
    const b = await request.json().catch(() => ({})) as { accept?: boolean }
    return json({ redirectURI: b.accept ? '/consent?done=granted' : '/consent?done=denied' })
  }),
]
