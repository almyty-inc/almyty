/**
 * A run that slept while its hosted machine woke counts that time in its
 * Duration (backend machine-wait.ts), and the Duration's tooltip says how
 * much of it was the wake. Filmed: Duration 58s for 88 s of wall time.
 * Its step count is the one the API serves as stepCount: the step list.
 */
import { describe, it, expect } from 'vitest'
import { machineWaitTitle, runStepCount } from '../runs-tab'

describe('the Duration tooltip', () => {
  it('names the time spent waiting for the hosted machine', () => {
    expect(machineWaitTitle({ metadata: { machineWaitMs: 30_000 } })).toBe('Includes 30s waiting for the hosted machine to wake')
  })

  it('says nothing for a run that did not wait, or waited under a second', () => {
    expect(machineWaitTitle({ metadata: {} })).toBeUndefined()
    expect(machineWaitTitle({ metadata: undefined })).toBeUndefined()
    expect(machineWaitTitle({ metadata: { machineWaitMs: 400 } })).toBeUndefined()
  })
})

describe('the step count', () => {
  it('is the step list, not the turn counter', () => {
    expect(runStepCount({ currentStep: 10, steps: Array.from({ length: 21 }, () => ({}) as any) })).toBe(21)
  })
})
