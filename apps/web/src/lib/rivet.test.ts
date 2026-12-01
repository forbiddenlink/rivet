import { describe, expect, it } from 'vitest'

import { RIVET_SHAPES, rivetShape } from './rivet'

describe('rivetShape', () => {
  it('gives every severity a shape, so colour is never the only signal', () => {
    expect(rivetShape('critical')).toBe('cross')
    expect(rivetShape('high')).toBe('dome')
    expect(rivetShape('medium')).toBe('ring')
    expect(rivetShape('low')).toBe('dot')
    expect(rivetShape('info')).toBe('dot')
  })

  it('keeps the four glyph shapes distinct from one another', () => {
    expect(new Set(RIVET_SHAPES).size).toBe(4)
  })
})
