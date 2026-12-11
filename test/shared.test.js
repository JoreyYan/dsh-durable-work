import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')

test('owner.js is the same file in every package, so each package installs on its own', () => {
  const [first, ...others] = ['effects', 'work-queue', 'outbox'].map(name => read(`packages/${name}/owner.js`))
  for (const other of others) assert.equal(other, first)
})
