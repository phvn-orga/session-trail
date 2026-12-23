// The trail's rules, pure so the tests pin each one: how a read or a write
// changes the entries, which one is active, what the cap drops, what a close
// does, how git's view of a worktree is compared before and after a command,
// and the text `/session-trail` prints.

import type { TrailAgent, TrailEntry } from '../types'

/** The kinds of loop, in the order an entry lists them. */
export const AGENTS: readonly TrailAgent[] = ['main', 'subagent', 'workflow']

/** The most entries a trail keeps: only to bound the state and the store. */
export const MAX_ENTRIES = 500

/** How long a conversation's trail is kept for a resume after it was last saved. */
export const KEEP_MS = 30 * 24 * 3600 * 1000

/** A git worktree (`repo` its common git directory) or a folder outside git (`repo` null). */
export type Place = { path: string; repo: string | null }

/** What one tool call did in one place. */
export type Work = Place & { kind: 'read' | 'write' }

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
    }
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
    ? { path: place.path, repo: place.repo, readers: [], writers: [], firstAt: at, lastAt: at, active: true }
    : { ...before, lastAt: at, active: true }
  return capped([entry, ...others])
}

/** The entries with the one at `path` back to read-only, and whether there was one. */
export function closed(entries: readonly TrailEntry[], path: string): { entries: readonly TrailEntry[]; found: boolean } {
  const entry = entries.find(it => it.path === path)
  if (entry === undefined) return { entries, found: false }
  if (entry.writers.length === 0) return { entries, found: true }
  const readers = AGENTS.filter(kind => entry.readers.includes(kind) || entry.writers.includes(kind))
  return { entries: entries.map(it => (it === entry ? { ...entry, readers, writers: [] } : it)), found: true }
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
 * What git says of a worktree's tracked state: `HEAD` (commit and branch)
 * and each tracked file that differs from it, with its index object, as
 * `git status --porcelain=v2 --branch` prints them; and a digest of the
 * unstaged changes' contents (`git diff`), null when there are none. Any
 * difference between two of them is a write.
 */
export type Snapshot = { status: string; diff: string | null }

/**
 * What `snapshot` keeps of `git status --porcelain=v2 --branch -uno -z`:
 * the `HEAD` lines and the entries, not the upstream and its distance, which
 * a fetch changes without writing in the worktree.
 */
export function trackedStatus(stdout: string): string {
  return stdout
    .split('\0')
    .filter(line => line !== '' && (!line.startsWith('# ') || line.startsWith('# branch.oid ') || line.startsWith('# branch.head ')))
    .join('\0')
}

/**
 * Whether a tracked file differs from the index, so that its contents must be
 * read to see a later change: the second letter of an entry's `XY`. A
 * staged change shows in the entry's index object already.
 */
export function hasUnstaged(status: string): boolean {
  return status.split('\0').some(line => /^[12u] .[^.]/.test(line))
}

/** Whether a tracked file differs from `HEAD` or the index. */
export const isDirty = (snapshot: Snapshot): boolean => snapshot.status.split('\0').some(line => !line.startsWith('# '))

/**
 * Whether a command wrote in a worktree, given what git said before it ran
 * (undefined: the worktree was not there, as before a clone) and after. A
 * worktree new to the command is written in only when a tracked file differs.
 */
export function wroteIn(before: Snapshot | undefined, after: Snapshot): boolean {
  if (before === undefined) return isDirty(after)
  return before.status !== after.status || before.diff !== after.diff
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
