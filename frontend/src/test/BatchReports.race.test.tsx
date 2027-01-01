import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BatchReports, type BatchReport, type BatchSummary } from '../BatchReports'

afterEach(cleanup)

function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const a: BatchSummary = { id: 'batch-a', createdAt: 1, format: 'OME_DYNAMIC_V1', items: [] }
const b: BatchSummary = { ...a, id: 'batch-b', createdAt: 2 }

function report(batch: BatchSummary, detail: string): BatchReport {
  const snapshot = {
    id: 'slide', displayName: 'Fixture', sourcePath: '/synthetic', sourceFingerprint: 'fixture',
    configurationRevision: 'config', selectedSeries: 0, downsample: 1, cropX: 0, cropY: 0, cropWidth: 1, cropHeight: 1,
  }
  const item = { snapshot, artifactRevisionId: '', state: 'FAILED', detail, attempts: 1 }
  return {
    batchId: batch.id, createdAt: batch.createdAt, format: batch.format, queuePaused: false,
    slides: [{ item, artifact: null, artifactBytes: 0, delivery: { state: 'NOT_REQUESTED', detail: '', nextAction: '' }, nextAction: '' }],
  }
}

function fixture() {
  return {
    onReport: vi.fn<(id: string) => Promise<BatchReport>>(),
    onRetry: vi.fn(), onCancel: vi.fn(), onExport: vi.fn(),
  }
}

const refresh = () => screen.getByRole('button', { name: 'Refresh batch report' })
const selection = () => screen.getByRole('combobox', { name: 'Saved batch' })

async function settleOld(request: ReturnType<typeof pending<BatchReport>>, outcome: string) {
  await act(async () => {
    if (outcome === 'success') request.resolve(report(a, 'Obsolete report'))
    else request.reject(new Error('Obsolete error'))
    await request.promise.catch(() => undefined)
  })
}

function expectCurrent(batch: BatchSummary, detail: string) {
  expect(selection()).toHaveValue(batch.id)
  expect(screen.getByText(detail)).toBeInTheDocument()
  expect(screen.queryByText('Obsolete report')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
}

it.each(['success', 'failure'])('keeps the single refresh after late initial %s', async (outcome) => {
  const props = fixture()
  const initial = pending<BatchReport>(), manual = pending<BatchReport>()
  props.onReport.mockReturnValueOnce(initial.promise).mockReturnValueOnce(manual.promise)
  render(<BatchReports batches={[a, b]} {...props} />)
  expect(selection()).toHaveValue(a.id)
  expect(props.onReport).toHaveBeenCalledExactlyOnceWith(a.id)
  props.onReport.mockClear()
  fireEvent.click(refresh())
  expect(refresh()).toBeDisabled()
  expect(props.onReport).toHaveBeenCalledExactlyOnceWith(a.id)
  await act(async () => { manual.resolve(report(a, 'Latest report')); await manual.promise })
  expectCurrent(a, 'Latest report')
  expect(refresh()).toBeEnabled()
  await settleOld(initial, outcome)
  expectCurrent(a, 'Latest report')
  expect(refresh()).toBeEnabled()
  expect(props.onReport).toHaveBeenCalledExactlyOnceWith(a.id)
})

it.each(['success', 'failure'])('keeps the selected batch after prior initial %s', async (outcome) => {
  const props = fixture()
  const initial = pending<BatchReport>()
  props.onReport.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(report(b, 'Selected report'))
  render(<BatchReports batches={[a, b]} {...props} />)
  fireEvent.change(selection(), { target: { value: b.id } })
  await screen.findByText('Selected report')
  await settleOld(initial, outcome)
  expectCurrent(b, 'Selected report')
  expect(props.onReport.mock.calls).toEqual([[a.id], [b.id]])
})

async function replaceWhileRefreshing() {
  const props = fixture()
  const old = pending<BatchReport>()
  props.onReport.mockResolvedValueOnce(report(a, 'Original report')).mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(report(b, 'Replacement report'))
  const view = render(<BatchReports batches={[a]} {...props} />)
  await screen.findByText('Original report')
  fireEvent.click(refresh())
  expect(refresh()).toBeDisabled()
  // The parent can replace the list even when the selector is disabled.
  view.rerender(<BatchReports batches={[b]} {...props} />)
  await screen.findByText('Replacement report')
  expect(screen.queryByText('Original report')).not.toBeInTheDocument()
  return { props, old }
}

it.each(['success', 'failure'])('ignores prior refresh %s after the parent replaces the batch', async (outcome) => {
  const { props, old } = await replaceWhileRefreshing()
  await settleOld(old, outcome)
  expectCurrent(b, 'Replacement report')
  expect(refresh()).toBeEnabled()
  expect(props.onReport.mock.calls).toEqual([[a.id], [a.id], [b.id]])
})

it.each(['success', 'failure'])('keeps the new refresh busy through prior refresh %s', async (outcome) => {
  const { props, old } = await replaceWhileRefreshing()
  const current = pending<BatchReport>()
  props.onReport.mockReturnValueOnce(current.promise)
  expect(refresh()).toBeEnabled()
  fireEvent.click(refresh())
  expect(refresh()).toBeDisabled()
  await settleOld(old, outcome)
  expectCurrent(b, 'Replacement report')
  expect(refresh()).toBeDisabled()
  await act(async () => { current.resolve(report(b, 'Current report')); await current.promise })
  expectCurrent(b, 'Current report')
  expect(refresh()).toBeEnabled()
  expect(props.onReport.mock.calls).toEqual([[a.id], [a.id], [b.id], [b.id]])
})

it.each(['Retry Fixture', 'Cancel unfinished slides', 'Load older batches'])('waits for %s before rereading', async (name) => {
  const props = fixture()
  const gate = pending<void>()
  const onRetry = vi.fn(() => gate.promise), onCancel = vi.fn(() => gate.promise), onLoadOlder = vi.fn(() => gate.promise)
  const first = report(a, 'Before action')
  if (name === 'Cancel unfinished slides') first.slides[0].item.state = 'RUNNING'
  props.onReport.mockResolvedValueOnce(first).mockResolvedValueOnce(report(a, 'After action'))
  render(<BatchReports batches={[a, b]} onReport={props.onReport} onRetry={onRetry} onCancel={onCancel} onExport={props.onExport} onLoadOlder={onLoadOlder} />)
  await screen.findByText('Before action')
  fireEvent.click(screen.getByRole('button', { name }))
  expect(onRetry.mock.calls).toEqual(name === 'Retry Fixture' ? [[a.id, 'slide']] : [])
  expect(onCancel.mock.calls).toEqual(name === 'Cancel unfinished slides' ? [[a.id]] : [])
  expect(onLoadOlder.mock.calls).toEqual(name === 'Load older batches' ? [[]] : [])
  expect(props.onReport).toHaveBeenCalledExactlyOnceWith(a.id)
  expect(refresh()).toBeDisabled()
  await act(async () => { gate.resolve(undefined); await gate.promise })
  expectCurrent(a, 'After action')
  expect(props.onReport.mock.calls).toEqual([[a.id], [a.id]])
})

it('skips the old reread if the batch changes during an action', async () => {
  const props = fixture()
  const gate = pending<void>()
  props.onRetry.mockReturnValueOnce(gate.promise)
  props.onReport.mockResolvedValueOnce(report(a, 'Before retry')).mockResolvedValueOnce(report(b, 'New batch'))
  const view = render(<BatchReports batches={[a]} {...props} />)
  await screen.findByText('Before retry')
  fireEvent.click(screen.getByRole('button', { name: 'Retry Fixture' }))
  expect(props.onRetry).toHaveBeenCalledExactlyOnceWith(a.id, 'slide')
  view.rerender(<BatchReports batches={[b]} {...props} />)
  await screen.findByText('New batch')
  await act(async () => { gate.resolve(undefined); await gate.promise })
  expectCurrent(b, 'New batch')
  expect(refresh()).toBeEnabled()
  expect(props.onReport.mock.calls).toEqual([[a.id], [b.id]])
})
