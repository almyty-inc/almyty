import { describe, it, expect } from 'vitest'

import {
  parseTemplateSettings,
  readTemplateId,
  readTemplateSettings,
  settingsFromStartPath,
  signInForTemplate,
  templateFromStartPath,
  templateStartPath,
} from '../template-start'

describe('the example a "Build this" link carries', () => {
  it('reads a template id of the catalog shape only', () => {
    expect(readTemplateId('ask-me-first')).toBe('ask-me-first')
    expect(readTemplateId(' Ask-Me-First ')).toBe('ask-me-first')
    for (const bad of [null, undefined, '', '-x', '../etc', 'a b', 'a/b', 'x'.repeat(65), '<script>']) {
      expect(readTemplateId(bad)).toBeNull()
    }
  })

  it('reads settings as key:number pairs only', () => {
    expect(readTemplateSettings('travelMinutes:60')).toBe('travelMinutes:60')
    expect(readTemplateSettings('travelMinutes:60,other:2')).toBe('travelMinutes:60,other:2')
    for (const bad of ['travelMinutes:sixty', 'travelMinutes=60', 'x:1;drop', ':60', 'travelMinutes:-5', '']) {
      expect(readTemplateSettings(bad)).toBeNull()
    }
    expect(parseTemplateSettings('travelMinutes:60')).toEqual({ travelMinutes: 60 })
    expect(parseTemplateSettings('junk')).toEqual({})
  })

  it('round-trips through /start/<id>?settings=… and the sign-in returnTo', () => {
    const path = templateStartPath('ask-me-first', 'travelMinutes:60')
    expect(path).toBe('/start/ask-me-first?settings=travelMinutes%3A60')
    expect(templateFromStartPath(path)).toBe('ask-me-first')
    expect(settingsFromStartPath(path)).toBe('travelMinutes:60')
    expect(templateStartPath('ask-me-first')).toBe('/start/ask-me-first')
    expect(templateStartPath('ask-me-first', 'not valid')).toBe('/start/ask-me-first')
    expect(signInForTemplate('ask-me-first', 'travelMinutes:60')).toBe(
      `/auth/login?returnTo=${encodeURIComponent('/start/ask-me-first?settings=travelMinutes%3A60')}`,
    )
  })

  it('a path that is not /start/ names no template', () => {
    expect(templateFromStartPath('/agents/new')).toBeNull()
    expect(templateFromStartPath(null)).toBeNull()
    expect(settingsFromStartPath('/agents?settings=travelMinutes:60')).toBeNull()
  })
})
