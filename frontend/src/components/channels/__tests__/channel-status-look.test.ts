import { describe, expect, it } from 'vitest'
import { CHANNEL_STATUS, channelStatusLook } from '../channel-meta'

// A desktop app is never published, so it read "Draft" forever.
describe('channelStatusLook', () => {
  it('says a desktop or terminal app has not been built yet, instead of Draft', () => {
    expect(channelStatusLook({ type: 'desktop', status: 'draft' })).toEqual({ label: 'Not built yet', variant: 'outline' })
    expect(channelStatusLook({ type: 'tui', status: 'draft' }).label).toBe('Not built yet')
  })

  it('follows its builds once there are any', () => {
    expect(channelStatusLook({ type: 'desktop', status: 'building' })).toBe(CHANNEL_STATUS.building)
    expect(channelStatusLook({ type: 'desktop', status: 'built' })).toBe(CHANNEL_STATUS.built)
    expect(channelStatusLook({ type: 'desktop', status: 'failed' }).label).toBe('Build failed')
  })

  it('leaves the channels that go live as they were', () => {
    expect(channelStatusLook({ type: 'web', status: 'draft' }).label).toBe('Draft')
    expect(channelStatusLook({ type: 'slack', status: 'live' }).label).toBe('Live')
  })
})
