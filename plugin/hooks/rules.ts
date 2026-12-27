// The trail's rules, pure so the tests pin each one: how a read or a write
// changes the entries, which one is active, what the cap drops, what a close
// does, how git's view of a worktree is compared before and after a command,
// and the text `/session-trail` prints.

import type { TrailAgent, TrailEntry } from '../types'

/** The kinds of loop, in the order an entry lists them. */
export const AGENTS: readonly TrailAgent[] = ['main', 'subagent', 'workflow']

/** The most entries a trail keeps: only to bound the state and the store. */
export const MAX_ENTRIES = 500

/** The most files an entry keeps, to bound the state and the store. */
export const MAX_FILES = 100

/** How long a conversation's trail is kept for a resume after it was last saved. */
export const KEEP_MS = 30 * 24 * 3600 * 1000

/** A git worktree (`repo` its common git directory) or a folder outside git (`repo` null). */
export type Place = { path: string; repo: string | null; temporary?: true }

/** What one tool call did in one place. */
export type Work = Place & { kind: 'read' | 'write'; files?: readonly string[] }

const union = (list: readonly TrailAgent[], agent: TrailAgent) => AGENTS.filter(kind => kind === agent || list.includes(kind))

/**
 * The entries after `agent` did `works` at `at`: each place's entry goes
 * first, in the order given, created when new; a write is kept until a close.
 */
export function worked(entries: readonly TrailEntry[], works: readonly Work[], agent: TrailAgent, at: number): TrailEntry[] {
  let next = [...entries]
  for (const work of works) {
    const before = next.find(entry => entry.path === work.path)
    const entry: TrailEntry = {
      path: work.path,
      repo: work.repo,
      readers: work.kind === 'read' ? union(before?.readers ?? [], agent) : (before?.readers ?? []),
      writers: work.kind === 'write' ? union(before?.writers ?? [], agent) : (before?.writers ?? []),
      firstAt: before?.firstAt ?? at,
      lastAt: at,
      active: before?.active ?? false,
      ...(work.temporary === true && { temporary: true }),
    }
    // A folder that became a worktree has git to tell its files.
    const files = work.repo === null ? [...new Set([...(work.files ?? []), ...(before?.files ?? [])])].slice(0, MAX_FILES) : []
    if (files.length > 0) entry.files = files
    next = [entry, ...next.filter(other => other !== before)]
  }
  return capped(next)
}

/**
 * The entries once the session's directory is at `place`, none when null:
 * that entry becomes the active one, listed first and dated `at`, created
 * when new. The same array when it already was the active one.
 */
export function located(entries: readonly TrailEntry[], place: Place | null, at: number): readonly TrailEntry[] {
  const before = place === null ? undefined : entries.find(entry => entry.path === place.path)
  if (place === null ? !entries.some(entry => entry.active) : before?.active === true) return entries
  const others = entries.filter(entry => entry !== before).map(entry => (entry.active ? { ...entry, active: false } : entry))
  if (place === null) return others
  const entry: TrailEntry = before === undefined
    ? { ...place, readers: [], writers: [], firstAt: at, lastAt: at, active: true }
    : { ...before, lastAt: at, active: true }
  return capped([entry, ...others])
}

/** The entries with the one at `path` back to read-only, and whether there was one. */
export function closed(entries: readonly TrailEntry[], path: string): { entries: readonly TrailEntry[]; found: boolean } {
  const entry = entries.find(it => it.path === path)
  if (entry === undefined) return { entries, found: false }
  if (entry.writers.length === 0) return { entries, found: true }
  const readers = AGENTS.filter(kind => entry.readers.includes(kind) || entry.writers.includes(kind))
  const { files: _, ...kept } = entry
  return { entries: entries.map(it => (it === entry ? { ...kept, readers, writers: [] } : it)), found: true }
}

/** `list`, most recent first, within `MAX_ENTRIES`: the least recent leaves first, never the active one. */
function capped(list: TrailEntry[]): TrailEntry[] {
  while (list.length > MAX_ENTRIES) {
    const dropped = list.findLast(entry => !entry.active)
    if (dropped === undefined) break
    list = list.filter(entry => entry !== dropped)
  }
  return list
}

// ---------------------------------------------------------------------------
// A worktree before and after a command

/**
 * What git says of a worktree's tracked state: `HEAD` (commit and branch),
 * and each tracked file that differs from it, by its path from the root,
 * with its status line (the index object among it) and the object of its
 * contents on disk when they differ from the index.
 */
export type Snapshot = { head: string; files: Record<string, string> }

/**
 * What `git status --porcelain=v2 --branch -uno -z` says: the `HEAD` lines,
 * not the upstream and its distance, which a fetch changes without writing
 * in the worktree; and each tracked file, with whether its contents on disk
 * must be read to see a later change (changed since the index, and there).
 */
export function parseStatus(stdout: string): { head: string; files: Array<{ path: string; line: string; read: boolean }> } {
  const records = stdout.split('\0')
  const head: string[] = []
  const files: Array<{ path: string; line: string; read: boolean }> = []
  for (let i = 0; i < records.length; i++) {
    const record = records[i] as string
    if (record.startsWith('# branch.oid ') || record.startsWith('# branch.head ')) head.push(record)
    // The fields before the path: an ordinary entry has 8, a rename 9 and its old path in the next record, a conflict 10.
    const fields = { '1': 8, '2': 9, u: 10 }[record[0] as string]
    if (fields === undefined) continue
    const path = record.split(' ').slice(fields).join(' ')
    const line = record[0] === '2' ? `${record}\0${records[++i] ?? ''}` : record
    const worktree = record[3]
    files.push({ path, line, read: worktree !== '.' && worktree !== 'D' })
  }
  return { head: head.join('\0'), files }
}

/**
 * Whether a command wrote in a worktree, given what git said before it ran
 * (undefined: the worktree was not there, as before a clone) and after,
 * leaving out `others`, the files another call of the session wrote
 * meanwhile, which that call counts. A worktree new to the command is
 * written in only where a tracked file differs.
 */
export function wroteIn(before: Snapshot | undefined, after: Snapshot, others: readonly string[] = []): boolean {
  const mine = (path: string) => !others.includes(path)
  if (before === undefined) return Object.keys(after.files).some(mine)
  if (before.head !== after.head) return true
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  return [...paths].some(path => mine(path) && before.files[path] !== after.files[path])
}

// ---------------------------------------------------------------------------
// What the store keeps

/** A conversation's trail as saved, and when. */
export type Saved = { entries: TrailEntry[]; at: number }
/** The trails saved, by conversation. */
export type Saves = Record<string, Saved>

/**
 * How much of the store the trails may take, in bytes of JSON: the store is
 * one file every session shares, refused past 4 MiB.
 */
export const STORE_BUDGET = 2 * 1024 * 1024

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/**
 * `saves` within `budget`: those saved more than 30 days ago leave, then the
 * ones saved longest ago, never `keep` (the one being saved); when it alone
 * is past the budget, its least recent entries leave.
 */
export function fitted(saves: Saves, now: number, keep?: string, budget = STORE_BUDGET): Saves {
  const kept = Object.entries(saves).filter(([id, saved]) => id === keep || now - saved.at <= KEEP_MS)
  // `{"id":value,...}`: a brace, then each member's key, colon, value and a comma or the closing brace.
  const sizes = new Map(kept.map(([id, saved]) => [id, bytes(id) + 1 + bytes(saved) + 1]))
  let total = 1 + [...sizes.values()].reduce((sum, size) => sum + size, 0)
  const oldestFirst = kept.filter(([id]) => id !== keep).sort(([, a], [, b]) => a.at - b.at)
  const dropped = new Set<string>()
  for (const [id] of oldestFirst) {
    if (total <= budget) break
    dropped.add(id)
    total -= sizes.get(id) ?? 0
  }
  const result: Saves = Object.fromEntries(kept.filter(([id]) => !dropped.has(id)))
  const own = keep === undefined ? undefined : result[keep]
  if (own !== undefined && total > budget) {
    const entries = [...own.entries]
    while (entries.length > 0 && total > budget) total -= bytes(entries.pop()) + 1
    result[keep as string] = { ...own, entries }
    // The count above is close, not exact, at the last entries: the text decides.
    while (entries.length > 0 && bytes(result) > budget) {
      entries.pop()
      result[keep as string] = { ...own, entries }
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// What `/session-trail` prints

const ago = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`
}

/** The trail as text, most recent first. */
export function describe(entries: readonly TrailEntry[], now: number): string {
  if (entries.length === 0) return 'The session has not been anywhere yet.'
  const lines = entries.map(entry => {
    const marks = [entry.repo === null ? 'outside git' : null, entry.active ? 'here' : null].filter(Boolean)
    const parts = [
      `${entry.path}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`,
      entry.writers.length > 0 ? `written by ${entry.writers.join(', ')}` : null,
      entry.readers.length > 0 ? `read by ${entry.readers.join(', ')}` : null,
      `last ${ago(now - entry.lastAt)}, first ${ago(now - entry.firstAt)}`,
    ]
    return `- ${parts.filter(Boolean).join(' · ')}`
  })
  return [`Where the session went, most recent first (${entries.length}):`, ...lines].join('\n')
}
