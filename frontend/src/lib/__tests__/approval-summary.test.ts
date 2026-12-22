import { describe, it, expect } from 'vitest'

import { actionDetailsOf, callTitle, isLongValue, policyStepOf, withoutInternalFields } from '../approval-summary'
import { formatDateTime } from '../utils'

/**
 * A held calendar call showed its arguments as JSON with the server's own
 * `_gate` bookkeeping in it. The approval now reads as label/value rows.
 */
describe('actionDetailsOf', () => {
  it('labels a held call\'s arguments with the schema\'s titles, in words otherwise, and drops _-prefixed fields', () => {
    const payload = {
      tool: 'Creates an event',
      parameters: { calendarId: 'primary', send_updates: 'all', _internal: 'x', requestBody: { summary: 'Dentist', attendees: [{ email: 'a@x.example' }, { email: 'b@x.example' }] } },
      _gate: { paramsHash: 'h' },
    }
    const schema = { properties: { calendarId: { title: 'Calendar' }, requestBody: { properties: { summary: { title: 'Title' } } } } }
    // The schema's parameters first, in its order; send_updates (not in it) after.
    expect(actionDetailsOf(payload, schema)).toEqual([
      { label: 'Calendar', value: 'primary' },
      { label: 'Request body › Title', value: 'Dentist' },
      { label: 'Request body › Attendees', value: 'a@x.example, b@x.example' },
      { label: 'Send updates', value: 'all' },
    ])
  })

  it('reads a request_approval payload with no parameters as the payload itself, minus the tool name and internals', () => {
    expect(actionDetailsOf({ tool: 't', amount: 820, currency: 'EUR', _gate: {} })).toEqual([
      { label: 'Amount', value: '820' },
      { label: 'Currency', value: 'EUR' },
    ])
  })

  it('gives nothing for an empty or missing payload', () => {
    expect(actionDetailsOf(null)).toEqual([])
    expect(actionDetailsOf({ _gate: { kind: 'tool_call' } })).toEqual([])
  })

  it('reads a moved event\'s times as dates, labelled "Start" and "End" rather than "Start › Date time"', () => {
    const payload = {
      tool: 'Updates an event',
      parameters: { start: { dateTime: '2026-10-23T10:30:00Z' }, end: { dateTime: '2026-10-23T11:30:00Z', timeZone: 'Europe/Berlin' }, eventId: 'ev-review' },
    }
    const rows = actionDetailsOf(payload)
    expect(rows[0]).toEqual({ label: 'Start', value: formatDateTime('2026-10-23T10:30:00Z') })
    expect(rows[0].value).not.toContain('T10:30')
    // Two fields under it: each keeps its own label, the time still in words.
    expect(rows[1]).toEqual({ label: 'End › Date time', value: formatDateTime('2026-10-23T11:30:00Z') })
    expect(rows[2]).toEqual({ label: 'End › Time zone', value: 'Europe/Berlin' })
    expect(rows[3]).toEqual({ label: 'Event id', value: 'ev-review' })
  })

  it('leaves a plain date and things that only look like numbers as they are', () => {
    expect(actionDetailsOf({ parameters: { due: '2026-10-23', orderId: '20261023' } })).toEqual([
      { label: 'Due', value: '2026-10-23' },
      { label: 'Order id', value: '20261023' },
    ])
  })

  it("follows the tool's parameter order, and puts a start before an end whatever order the call sent", () => {
    const schema = { properties: { summary: {}, location: {}, endTime: {}, startTime: {} } }
    const labels = (rows: Array<{ label: string }>) => rows.map((r) => r.label)
    // Schema order (summary, location), then the start pulled ahead of the end.
    expect(labels(actionDetailsOf({ parameters: { endTime: 'b', location: 'Room 2', startTime: 'a', summary: 'Review' } }, schema)))
      .toEqual(['Summary', 'Location', 'Start time', 'End time'])
    // No schema: the call's own order, but End never before Start.
    expect(labels(actionDetailsOf({ parameters: { end: { dateTime: '2026-10-23T11:30:00Z' }, eventId: 'ev', start: { dateTime: '2026-10-23T10:30:00Z' } } })))
      .toEqual(['Start', 'End', 'Event id'])
    // A field merely containing "end" is not an end: send_updates keeps its place.
    expect(labels(actionDetailsOf({ parameters: { send_updates: 'all', start: 'a' } }))).toEqual(['Send updates', 'Start'])
  })

  it('reads a list of objects as items with their own fields, not one joined line', () => {
    const rows = actionDetailsOf({
      tool: 'request_approval',
      comments: [
        { repo: 'almyty-inc/northwind-shop-demo', issue: 1, body: 'Thanks -- bot 1', _id: 'x' },
        { repo: 'almyty-inc/northwind-shop-demo', issue: 2, body: 'Thanks -- bot 2' },
      ],
    })
    expect(rows).toEqual([
      {
        label: 'Comments',
        value: '2 items',
        items: [
          [{ label: 'Repo', value: 'almyty-inc/northwind-shop-demo' }, { label: 'Issue', value: '1' }, { label: 'Body', value: 'Thanks -- bot 1' }],
          [{ label: 'Repo', value: 'almyty-inc/northwind-shop-demo' }, { label: 'Issue', value: '2' }, { label: 'Body', value: 'Thanks -- bot 2' }],
        ],
      },
    ])
    // Item fields take the titles of the array's item schema.
    const titled = actionDetailsOf({ parameters: { lines: [{ sku: 'A', qty: 2 }] } }, { properties: { lines: { items: { properties: { sku: { title: 'Product' } } } } } })
    expect(titled[0].items).toEqual([[{ label: 'Product', value: 'A' }, { label: 'Qty', value: '2' }]])
    // A list of plain values, or of one-field objects, stays one line.
    expect(actionDetailsOf({ parameters: { labels: ['bug', 'triage'] } })).toEqual([{ label: 'Labels', value: 'bug, triage' }])
  })

  it('tells text from short values', () => {
    expect(isLongValue('almyty-inc/northwind-shop-demo')).toBe(false)
    expect(isLongValue('Line one\nLine two')).toBe(true)
    expect(isLongValue('x'.repeat(60))).toBe(true)
  })
})

describe('withoutInternalFields', () => {
  it('drops _-prefixed keys at every depth', () => {
    expect(withoutInternalFields({ a: 1, _gate: { call: {} }, b: { _c: 2, d: [{ _e: 1, f: 2 }] } })).toEqual({ a: 1, b: { d: [{ f: 2 }] } })
  })
})

describe('policyStepOf', () => {
  const progress = (currentStep: number, steps: Array<[string, string, number, number]>) => ({
    amount: 2500,
    _policy: {
      policyId: 'p1',
      policyName: 'Big refunds',
      approvals: [],
      progress: {
        currentStep,
        satisfied: false,
        steps: steps.map(([name, approverRole, required, satisfiedBy], index) => ({
          index, name, approverRole, required, satisfiedBy, satisfied: satisfiedBy >= required,
        })),
      },
    },
  })

  it('says which step a multi-step request is on and who it waits for', () => {
    const payload = progress(1, [['Finance review', 'finance', 1, 1], ['Admin sign-off', 'admin', 1, 0], ['Owner', 'owner', 1, 0]])
    expect(policyStepOf(payload)).toBe('Step 2 of 3 (Admin sign-off): waiting for an admin')
  })

  it('names a custom role and counts what a quorum still needs', () => {
    expect(policyStepOf(progress(0, [['Finance', 'finance', 1, 0], ['Admin', 'admin', 1, 0]]))).toBe(
      'Step 1 of 2 (Finance): waiting for someone with the “finance” role',
    )
    expect(policyStepOf(progress(0, [['Quorum', '*', 3, 1]]))).toBe('Step 1 of 1 (Quorum): waiting for 2 more approvers')
  })

  it('says nothing for a single plain approval or a request no policy governs', () => {
    expect(policyStepOf(progress(0, [['Approval', '*', 1, 0]]))).toBeNull()
    expect(policyStepOf({ amount: 1 })).toBeNull()
    expect(policyStepOf(null)).toBeNull()
  })

  it('never puts the internal bookkeeping in its words', () => {
    const text = policyStepOf(progress(0, [['Finance', 'finance', 1, 0], ['Admin', 'admin', 1, 0]]))!
    expect(text).not.toMatch(/policyId|_policy|p1/)
  })
})

describe('callTitle: what the call will do, for the Approvals list', () => {
  it('names the tool and what it acts on', () => {
    expect(callTitle({ tool: 'Create comment', parameters: { owner: 'almyty-inc', repo: 'northwind-shop-demo', issue_number: 1, body: 'Thanks' } })).toBe(
      'Create comment on almyty-inc/northwind-shop-demo#1',
    )
    // Grouped arguments ({ path, body }) read the same.
    expect(callTitle({ tool: 'Add labels', parameters: { path: { owner: 'a', repo: 'b', issue_number: 3 }, body: { labels: ['bug'] } } })).toBe('Add labels on a/b#3')
    expect(callTitle({ tool: 'Send email', parameters: { to: 'ana@x.example', subject: 'Hi' } })).toBe('Send email to ana@x.example')
    expect(callTitle({ tool: 'Create task', parameters: { title: 'Call back' } })).toBe('Create task: Call back')
    expect(callTitle({ tool: 'Ping', parameters: {} })).toBe('Ping')
    expect(callTitle({ reason: 'x' })).toBeNull()
  })
})
