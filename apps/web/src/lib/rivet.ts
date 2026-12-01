import type { Severity } from './analysis'

/** The four rivet glyphs, heaviest first. */
export const RIVET_SHAPES = ['cross', 'dome', 'ring', 'dot'] as const
export type RivetShape = (typeof RIVET_SHAPES)[number]

const SHAPE: Record<Severity, RivetShape> = {
  critical: 'cross',
  high: 'dome',
  medium: 'ring',
  low: 'dot',
  info: 'dot',
}

/** Severity is never colour alone: each level maps to a glyph shape. */
export function rivetShape(severity: Severity): RivetShape {
  return SHAPE[severity]
}
