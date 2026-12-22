import { describe, expect, it } from 'vitest'
import type { ToolKind } from '../../shared/api-types'
import { searchTerms, searchUpstreams } from '../../app/lib/upstream-search'

const ups = [{ id: 'a', name: 'Accounting' }, { id: 'b', name: 'Git-Hub Mirror' }, { id: 'c', name: 'Empty' }]
const t = (name: string, kind: ToolKind = 'read') => ({ name, kind })
const tools = new Map([['a', [t('list_invoices'), t('create-invoice', 'write')]], ['b', [t('list_issues'), t('listRepos', 'unknown')]]])
const find = (q: string, kinds: ToolKind[] | null = null) => searchUpstreams(ups, tools, q, kinds).map(r => [r.upstream.id, r.tools.map(x => x.name)])

describe('upstream search', () => {
  it('returns everything without tools for an empty query', () => {
    expect(searchTerms('  _ - ')).toEqual([])
    expect(find('  ')).toEqual([['a', []], ['b', []], ['c', []]])
  })
  it('matches upstream names, also without any tool names', () => {
    expect(find('EMPT')).toEqual([['c', []]])
    expect(searchUpstreams(ups, new Map(), 'git hub').map(r => r.upstream.id)).toEqual(['b'])
  })
  it('matches tool names, every word, with _ and - as spaces', () => {
    expect(find('list invoices')).toEqual([['a', ['list_invoices']]])
    expect(find('invoices_LIST')).toEqual([['a', ['list_invoices']]])
    expect(find('create invoice')).toEqual([['a', ['create-invoice']]])
    expect(find('list repos')).toEqual([['b', ['listRepos']]])
    expect(find('list')).toEqual([['a', ['list_invoices']], ['b', ['list_issues', 'listRepos']]])
  })
  it('does not combine words across the name and a tool, or across tools', () => {
    expect(find('accounting invoices')).toEqual([])
    expect(find('issues repos')).toEqual([])
  })
  it('only counts tools of the allowed kinds, names still match', () => {
    expect(find('invoice', ['write'])).toEqual([['a', ['create-invoice']]])
    expect(find('list', ['unknown'])).toEqual([['b', ['listRepos']]])
    expect(find('accounting', [])).toEqual([['a', []]])
  })
})
