import { describe, it, expect } from 'vitest'

import { connectionTestMessage } from '../connection-test'

/**
 * The page shows this sentence after "Test connection", never the raw
 * answer (it once printed `{"success":false,"statusCode":400}`).
 */
describe('connectionTestMessage', () => {
  it('uses a non-empty message first', () => {
    expect(connectionTestMessage({ success: false, message: 'Reached the API in 120 ms.', error: 'boom' })).toBe(
      'Reached the API in 120 ms.',
    )
  })

  it('falls back to a non-empty error', () => {
    expect(connectionTestMessage({ success: false, error: 'Connection refused' })).toBe('Connection refused')
  })

  it('skips a whitespace-only message and uses the error', () => {
    expect(connectionTestMessage({ success: false, message: '   ', error: 'Timed out' })).toBe('Timed out')
  })

  it('says the API did not answer when success is false and there is no text', () => {
    expect(connectionTestMessage({ success: false, statusCode: 400 })).toBe('The API did not answer.')
    expect(connectionTestMessage({ success: false, message: '', error: ' ' })).toBe('The API did not answer.')
  })

  it('says the API answered otherwise', () => {
    expect(connectionTestMessage({ success: true })).toBe('The API answered.')
    expect(connectionTestMessage({})).toBe('The API answered.')
    expect(connectionTestMessage(undefined)).toBe('The API answered.')
  })

  it('treats null as an empty answer', () => {
    expect(connectionTestMessage(null)).toBe('The API answered.')
  })
})
