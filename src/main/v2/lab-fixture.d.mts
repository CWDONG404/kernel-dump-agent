export function fixtureDump(options?: {
  code?: number
  conflict?: boolean
  noOwner?: boolean
  withPage?: boolean
  withoutContext?: boolean
}): Buffer

export function faultAccessFixture(mode?: 'image' | 'null' | 'low' | 'alias' | 'conflict' | 'captured' | 'invalid' | 'short'): Buffer
