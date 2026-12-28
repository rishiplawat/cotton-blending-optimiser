// The parts of these screens that are not in the public version. Where they are
// used is the real code.

import type { Band, ColourKey } from '@/pages/BaleMix'
import type { BaleRow } from '@/types'

/**
 * The header names each column goes by in the fibre-test and ERP exports that
 * mills use, so that a pasted sheet is read whatever its column order.
 */
export const HEADER_ALIASES: Record<string, string[]> = {}

/** Where to centre each colour band when the mill gives only a tolerance. */
export function autoBands(_rows: BaleRow[], _colour: Record<ColourKey, Band>): Record<ColourKey, Band> {
  throw new Error('Placing the colour band is not included in the public version.')
}
