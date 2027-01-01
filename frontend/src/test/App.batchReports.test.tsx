import { Profiler } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App } from '../App'
import type { BatchItem, BatchReport, BatchSummary } from '../BatchReports'

// Keep App, BatchReports and api.ts real. No image reader, desktop bridge or live transport.
vi.mock('../SlideViewer', () => ({ SlideViewer: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const A = 'batch-A1'
const B = 'batch-B2'
const list = '/api/batches?limit=50&offset=0'
const reportA = '/api/batches/batch-A1/report'
const reportB = '/api/batches/batch-B2/report'
const mount = ['/api/session', '/api/datasets', '/api/capabilities',
  '/api/features', '/api/viewer/connection', '/api/datasets']

function item(id: string, displayName: string, state: string): BatchItem {
  return {
    snapshot: { id, displayName, sourcePath: '/synthetic/' + id, sourceFingerprint: 'fixture',
      configurationRevision: 'config', selectedSeries: 0, downsample: 1,
      cropX: 0, cropY: 0, cropWidth: 1, cropHeight: 1 },
    artifactRevisionId: '', state, detail: state, attempts: 1,
  }
}

function batch(id: string, label: string): BatchSummary {
  return { id, createdAt: 1, format: 'OME_DYNAMIC_V1',
    items: [item(id + '-failed', label, 'FAILED'), item(id + '-queued', 'Queued slide', 'QUEUED')] }
}

// A full page makes Load older available. The two item states enable both Retry and Cancel.
const page = [batch(A, 'List A'), batch(B, 'List B'),
  ...Array.from({ length: 48 }, (_, i) => batch('other-' + i, 'Other'))]

function report(id: string, label: string): BatchReport {
  const { createdAt, format, items } = batch(id, label)
  return { batchId: id, createdAt, format, queuePaused: false,
    slides: items.map((slide) => ({ item: slide, artifact: null, artifactBytes: 0, nextAction: '',
      delivery: { state: 'NOT_REQUESTED', detail: '', nextAction: '' } })) }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function deferred() {
  let resolve!: (response: Response) => void
  let reject!: (error: Error) => void
  const promise = new Promise<Response>((yes, no) => { resolve = yes; reject = no })
  return {
    promise,
    async reply(body: unknown, status = 200) {
      await act(async () => { resolve(json(body, status)); await promise })
    },
    async fail() {
      await act(async () => { reject(new Error('Late B0 failure')); await promise.catch(() => undefined) })
    },
  }
}

const workspace = () => within(screen.getByRole('dialog', { name: 'Saved batch workspace' }))
const select = () => workspace().getByRole('combobox', { name: 'Saved batch' })
const button = (name: string) => workspace().getByRole('button', { name })
const refresh = () => button('Refresh batch report')

function controls(label: string, busy: boolean) {
  const buttons = ['Refresh batch report', 'Load older batches', 'Export batch CSV',
    'Export batch JSON', 'Cancel unfinished slides', 'Retry ' + label]
  for (const control of [select(), ...buttons.map(button)]) {
    if (busy) expect(control).toBeDisabled()
    else expect(control).toBeEnabled()
  }
  if (busy) expect(workspace().getByRole('status')).toHaveTextContent('Updating batch')
  else expect(workspace().queryByRole('status')).toBeNull()
}

function current(id: string, label: string) {
  expect(select()).toHaveValue(id)
  const table = within(workspace().getByRole('table'))
  expect(table.getAllByRole('rowheader')).toHaveLength(2)
  expect(table.getByRole('rowheader', { name: new RegExp('^' + label) })).toBeVisible()
  expect(table.getByRole('rowheader', { name: /^Queued slide/ })).toBeVisible()
  expect(workspace().queryByRole('alert')).toBeNull()
  controls(label, false)
}

async function openA() {
  const calls: string[] = []
  const rerender = deferred()
  const reports: ReturnType<typeof deferred>[] = []
  let reads = 0
  vi.stubGlobal('forgeDesktop', undefined)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push(method + ' ' + url)
    if (method !== 'GET' || init?.body != null || init?.credentials !== 'same-origin') {
      calls.push('Unexpected request options')
      throw new Error('Unexpected request options')
    }
    switch (url) {
      case '/api/session': return json({})
      case '/api/datasets': return ++reads === 2 ? rerender.promise : json({ datasets: [] })
      case '/api/capabilities': return json({ conversionRuntime: 'fixture', derivativeRuntime: 'fixture',
        vsiConversion: true, dziGeneration: true, downsamples: [1] })
      case '/api/features': return json({ features: [] })
      case '/api/viewer/connection': return json({ connected: false, viewerUrl: '', deviceName: '', scopes: [] })
      case list: return json(page)
      case reportA:
      case reportB: {
        const request = deferred()
        reports.push(request)
        return request.promise
      }
      default: throw new Error('Unexpected offline request')
    }
  })

  // Keep the complete ledger. Even writes swallowed by App and unexpected list reloads fail.
  function trace(...reportPaths: string[]) {
    expect(calls).toEqual([...mount, list, ...reportPaths].map((url) => 'GET ' + url))
  }

  const commits = vi.fn()
  await act(async () => { render(<Profiler id="app" onRender={commits}><App /></Profiler>) })
  expect(calls).toEqual(mount.map((url) => 'GET ' + url))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Saved batch reports' })) })
  trace(reportA)
  expect(select()).toHaveValue(A)
  await reports[0].reply(report(A, 'A settled'))
  current(A, 'A settled')
  trace(reportA)

  async function finishDatasetRead() {
    // A new array from the second mount GET commits App state without starting slide services.
    const before = commits.mock.calls.length
    await rerender.reply({ datasets: [] })
    expect(commits.mock.calls.length).toBeGreaterThan(before)
  }

  return { reports, trace, finishDatasetRead }
}

it('App refreshes A exactly once across a dataset rerender and replaces the row', async () => {
  const { reports, trace, finishDatasetRead } = await openA()
  fireEvent.click(refresh())
  trace(reportA, reportA)
  controls('A settled', true)
  await finishDatasetRead()
  trace(reportA, reportA)
  controls('A settled', true)
  await reports[1].reply(report(A, 'A refreshed'))
  current(A, 'A refreshed')
  expect(workspace().queryByText('A settled')).toBeNull()
  trace(reportA, reportA)
})

it('App retains settled A and reports the failed refresh without retry', async () => {
  const { reports, trace, finishDatasetRead } = await openA()
  await finishDatasetRead()
  trace(reportA)
  fireEvent.click(refresh())
  controls('A settled', true)
  trace(reportA, reportA)
  await reports[1].reply({ detail: 'Synthetic refresh unavailable' }, 503)
  expect(select()).toHaveValue(A)
  expect(workspace().getByRole('rowheader', { name: /^A settled/ })).toBeVisible()
  expect(workspace().getByRole('alert')).toHaveTextContent('Synthetic refresh unavailable')
  controls('A settled', false)
  trace(reportA, reportA)
})

async function holdB() {
  const fixture = await openA()
  await fixture.finishDatasetRead()
  fixture.trace(reportA)
  fireEvent.change(select(), { target: { value: B } })
  fixture.trace(reportA, reportB)
  expect(select()).toHaveValue(B)
  expect(workspace().queryByRole('table')).toBeNull()
  expect(select()).toBeEnabled()
  expect(refresh()).toBeEnabled()
  return fixture
}

for (const outcome of ['success', 'failure']) {
  it('App keeps B1 after late B0 ' + outcome, async () => {
    const { reports, trace } = await holdB()
    fireEvent.click(refresh())
    expect(refresh()).toBeDisabled()
    expect(select()).toBeDisabled()
    trace(reportA, reportB, reportB)
    await reports[2].reply(report(B, 'B1 refreshed'))
    current(B, 'B1 refreshed')
    if (outcome === 'success') await reports[1].reply(report(B, 'B0 obsolete'))
    else await reports[1].fail()
    current(B, 'B1 refreshed')
    expect(workspace().queryByText('B0 obsolete')).toBeNull()
    trace(reportA, reportB, reportB)
  })

  it('App keeps reselected A after leaving pending B0 and late ' + outcome, async () => {
    const { reports, trace } = await holdB()
    fireEvent.change(select(), { target: { value: A } })
    trace(reportA, reportB, reportA)
    expect(select()).toHaveValue(A)
    expect(workspace().queryByRole('table')).toBeNull()
    await reports[2].reply(report(A, 'A reselected'))
    current(A, 'A reselected')
    if (outcome === 'success') await reports[1].reply(report(B, 'B0 obsolete'))
    else await reports[1].fail()
    current(A, 'A reselected')
    expect(workspace().queryByText('B0 obsolete')).toBeNull()
    trace(reportA, reportB, reportA)
  })
}
