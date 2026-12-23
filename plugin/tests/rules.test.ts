// The pure rules: git's view of a worktree compared before and after a
// command, and what the store keeps of the trails saved.

import { expect, test } from 'claude-code/testing'
import { KEEP_MS, type Saves, type Snapshot, fitted, parseStatus, wroteIn } from '../hooks/rules'
import type { TrailEntry } from '../types'

const status = (...records: string[]) => records.map(record => `${record}\0`).join('')

test('the status keeps HEAD and the tracked files, not the upstream, and says which contents to read', () => {
  const parsed = parseStatus(
    status(
      '# branch.oid c1',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +1 -0',
      '1 .M N... 100644 100644 100644 h0 h0 src/a file.ts',
      '1 M. N... 100644 100644 100644 h0 h1 b.ts',
      '1 .D N... 100644 100644 000000 h0 h0 gone.ts',
      '2 R. N... 100644 100644 100644 h0 h0 R100 new.ts',
      'old.ts',
    ),
  )
  expect(parsed.head).toBe('# branch.oid c1\0# branch.head main')
  expect(parsed.files.map(file => [file.path, file.read])).toEqual([
    ['src/a file.ts', true],
    ['b.ts', false],
    ['gone.ts', false],
    ['new.ts', false],
  ])
  expect(parsed.files[3]?.line).toContain('old.ts')
})

const snap = (head: string, files: Record<string, string> = {}): Snapshot => ({ head, files })

test('a change of HEAD or of a tracked file is a write, but for the files others wrote meanwhile', () => {
  expect(wroteIn(snap('c1'), snap('c1'))).toBe(false)
  expect(wroteIn(snap('c1'), snap('c2'))).toBe(true)
  expect(wroteIn(snap('c1', { 'a.ts': 'x' }), snap('c1', { 'a.ts': 'y' }))).toBe(true)
  expect(wroteIn(snap('c1'), snap('c1', { 'a.ts': 'y' }))).toBe(true)
  expect(wroteIn(snap('c1', { 'a.ts': 'x' }), snap('c1'))).toBe(true)
  // Another agent's Edit of `a.ts` during the command is that agent's write.
  expect(wroteIn(snap('c1', { 'a.ts': 'x' }), snap('c1', { 'a.ts': 'y' }), ['a.ts'])).toBe(false)
  expect(wroteIn(snap('c1'), snap('c1', { 'a.ts': 'y', 'b.ts': 'z' }), ['a.ts'])).toBe(true)
  // A worktree the command made: written in only where a tracked file differs.
  expect(wroteIn(undefined, snap('c1'))).toBe(false)
  expect(wroteIn(undefined, snap('c1', { 'a.ts': 'y' }))).toBe(true)
  expect(wroteIn(undefined, snap('c1', { 'a.ts': 'y' }), ['a.ts'])).toBe(false)
})

const DAY = 24 * 3600 * 1000
const NOW = 100 * DAY
const entry = (path: string): TrailEntry => ({ path, repo: null, readers: ['main'], writers: [], firstAt: 0, lastAt: 0, active: false })
const trail = (at: number, count: number) => ({ at, entries: Array.from({ length: count }, (_, i) => entry(`/data/${'x'.repeat(40)}/${i}`)) })
const size = (saves: Saves) => new TextEncoder().encode(JSON.stringify(saves)).length

test('the trails saved more than 30 days ago are dropped', () => {
  const saves = { old: trail(NOW - KEEP_MS - 1, 1), recent: trail(NOW - KEEP_MS + 1, 1) }
  expect(Object.keys(fitted(saves, NOW))).toEqual(['recent'])
})

test('past the budget, the conversations saved longest ago go first, never the one being saved', () => {
  const saves: Saves = { a: trail(NOW - 3, 10), b: trail(NOW - 2, 10), current: trail(NOW - 9, 10), c: trail(NOW - 1, 10) }
  const budget = size({ b: saves.b!, current: saves.current!, c: saves.c! })

  const kept = fitted(saves, NOW, 'current', budget)

  expect(Object.keys(kept).sort()).toEqual(['b', 'c', 'current'])
  expect(size(kept)).toBeLessThanOrEqual(budget)
})

test('a trail alone past the budget keeps its most recent entries', () => {
  const saves: Saves = { other: trail(NOW, 5), current: trail(NOW, 50) }
  const budget = size({ current: { at: NOW, entries: saves.current!.entries.slice(0, 20) } })

  const kept = fitted(saves, NOW, 'current', budget)

  expect(Object.keys(kept)).toEqual(['current'])
  expect(kept.current?.entries).toEqual(saves.current!.entries.slice(0, kept.current!.entries.length))
  expect(size(kept)).toBeLessThanOrEqual(budget)
})
