import { hooks } from './hooks.js'

export const name = 'test-hooks'
export const inject = ['tools']
export function apply(ctx) { return hooks.setup?.(ctx) }
