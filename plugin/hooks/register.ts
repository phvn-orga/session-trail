// The session-trail mod: where the session went. Each tool call that reads or
// writes, of the main thread, a subagent or a workflow's agent, marks the git
// worktree, or the folder outside git, it worked in; the one holding the
// session's directory is the active entry. The trail is published in this
// mod's state for other mods, printed by `/session-trail`, and drawn nowhere.
//
// A Bash call is a write by its effect, not its text: git's view of each
// worktree it runs in is taken before and after it, and any change to `HEAD`
// or a tracked file is a write (`rules.ts`, `git.ts`). Only a folder outside
// git falls back on a classifier of the command's text (`writes.ts`). A
// command the engine holds read-only is a read, and no state is taken for it.
// A file that an Edit, Write or NotebookEdit of the session wrote while the
// command ran is that call's write, left out of the comparison. A change made
// meanwhile from outside the session (the person's editor, another session)
// or by another Bash call of the session counts as this command's: git cannot
// tell who made it.
//
// The hooks sit at `tool.run`, behind the permission check: a refused call
// costs no git command, and the state before a command is taken when it is
// about to run, not before a person answered its prompt.
//
// The trail belongs to the conversation: a `/clear` or a resume starts
// another, and the one left is saved in the store for a resume, for 30 days,
// within a budget that keeps the store, shared by every session, below its
// limit. A reload of this mod takes the trail back from its state.

import type { EngineInterface, Register, Timer } from 'claude-code'
import type { SessionTrail, Trail, TrailAgent, TrailEntry } from '../types'
import { placeOf, snapshot } from './git'
import { type Place, type Saves, type Snapshot, type Work, closed, describe, fitted, located, worked, wroteIn } from './rules'
import { commandDirs, resolveDir } from './shell'
import { fromTemp, home as homeOf, mountedTemp, paths } from './system'
import { type Writes, commandWrites } from './writes'

type $ = EngineInterface

const TRAIL = { plugin: 'session-trail', key: 'trail' } as const
const WORKFLOW_AGENTS = { plugin: 'session-trail', key: 'workflowAgents' } as const
const COMMAND = 'session-trail'
/** The store's one key: every conversation's trail, so that their size is known and bounded at each save. */
const TRAILS = 'trails'
/** How many workflow agents are kept: their ids only tell a workflow's loop from a subagent's. */
const MAX_WORKFLOW_AGENTS = 1_000
/** How long a change waits before the trail is saved: the store is one file all sessions rewrite. */
const SAVE_DELAY_MS = 10_000

/** The noun as `engine.create` adds it; this mod's hook answers its calls, so a call gets this only when that hook fails. */
const STUB: SessionTrail = { close: async () => false }

// The current conversation's trail, and the changes to it applied one at a
// time, in the order they were asked. A reload starts them over: the trail
// is then taken back from the state.
let held: Trail | undefined
let queue: Promise<void> = Promise.resolve()
/** Whether `held` changed since it was last saved, and the save waiting. */
let dirty = false
let saving: Timer | undefined
/** Whether the person was told that a save failed: once per load. */
let toldSaveFailed = false

/**
 * The loops of a workflow, by `agentId`: those its script's `agent()` started
 * and those started from one of them, kept in the state to outlive a reload;
 * loaded once per load.
 */
let workflowAgents: Promise<Set<string>> | undefined
/** The subagents and teammates seen, by `agentId`. */
const subagents = new Set<string>()
/**
 * The files the session's Edit, Write and NotebookEdit calls wrote while a
 * Bash call ran, one set per Bash call running: the call's own comparison
 * leaves them out.
 */
const othersWrites = new Set<Set<string>>()
/** The Bash calls the engine held read-only at their permission check, by `tool_use_id`, until they run. */
const readOnlyCalls = new Set<string>()

export const register: Register = on => {
  on('engine.create', async (_, e, next) => ({ ...(await next(e)), sessionTrail: STUB }))
  on('sessionTrail.close', async ($, e) => ({ value: await close($, e.path) }))

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command
      .register({ name: COMMAND, description: 'Show where this session read and wrote: each worktree or folder, who, and when' })
      .catch(error => $.ui.log(`session-trail: cannot register /${COMMAND}: ${message(error)}`, { to: 'debug' }))
    void prune($)
    locate($)
    return result
  })
  // A /clear or a resume: the next change takes the other conversation's trail.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.id !== undefined) locate($)
    return result
  })
  on('session.end', async ($, e, next) => {
    await flush($)
    return next(e)
  })
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      locate($)
      dropVanished($)
    }
    return next(e)
  })
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) dropVanished($)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (result.agentId !== undefined) {
      const ofWorkflow = e.workflow !== undefined || (await agentOf($, e.parentAgentId)) === 'workflow'
      if (ofWorkflow) await addWorkflowAgent($, result.agentId)
      else subagents.add(result.agentId)
    }
    return result
  })

  on('tool.check', { tool: 'Bash', isReadOnly: true }, async ($, e, next) => {
    if (e.tool_use_id !== undefined) {
      // A call refused after its check never runs: bound what such ids leave behind.
      if (readOnlyCalls.size >= 100) readOnlyCalls.clear()
      readOnlyCalls.add(e.tool_use_id)
    }
    return next(e)
  })
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    const isReadOnly = e.tool_use_id !== undefined && readOnlyCalls.delete(e.tool_use_id)
    const others = new Set<string>()
    othersWrites.add(others)
    try {
      const call = await bashCall($, e.command, isReadOnly).catch(() => undefined)
      const result = await next(e)
      // A command refused beneath never ran. One that failed ran all the same,
      // and may have written before it failed.
      if (call !== undefined && result.deny === undefined) {
        // Read before the answer goes back: the model's next call must not count as this one's change.
        const works = await bashWorks($, call, isReadOnly || result.isReadOnly === true, others).catch(() => [])
        record($, Promise.resolve(call.session), agentOf($, e.agentId), async () => works)
      }
      if (e.agentId === undefined) locate($)
      return result
    } finally {
      othersWrites.delete(others)
    }
  })
  on('tool.run', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const file = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
    // Written while a command runs, from its start or until its end: that command's comparison leaves it out.
    const path = paths($).normalize(file)
    for (const others of othersWrites) others.add(path)
    const result = await next(e)
    for (const others of othersWrites) others.add(path)
    if (result.deny === undefined && result.isError !== true) fileWork($, file, 'write', e.agentId)
    return result
  })
  on('tool.run', { tool: ['Read', 'LSP'] }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined && result.isError !== true) {
      fileWork($, e.tool === 'LSP' ? e.filePath : e.file_path, 'read', e.agentId)
    }
    return result
  })
  // Tools another build registers (a native macOS or Linux build has neither): `path`, a folder or a file, else where the loop is.
  on('tool.run', { tool: /^(Grep|Glob)$/ }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined && result.isError !== true) searchWork($, (e as { path?: unknown }).path, e.agentId)
    return result
  })
  on('tool.run', { tool: ['EnterWorktree', 'ExitWorktree'] }, async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) locate($)
    return result
  })

  on('command.run', { command: COMMAND }, async $ => {
    dropVanished($)
    let text = ''
    await change($, (entries, now) => {
      text = describe(entries, now)
      return entries
    })
    return { text, isTextDisplayOnly: true }
  })
}

/**
 * The kind of loop: none is the main thread, one of a workflow is the
 * workflow's, a subagent's or a teammate's is a subagent's. A loop never seen
 * started that the engine does not list as an agent is a workflow's once a
 * workflow ran: a stalled workflow agent is retried under a new id, and no
 * `agent.spawn` is raised for it. The engine's own forks (compaction, memory)
 * read so too.
 */
async function agentOf($: $, agentId: string | undefined): Promise<TrailAgent> {
  if (agentId === undefined) return 'main'
  const workflow = await workflowAgentsOf($)
  if (workflow.has(agentId)) return 'workflow'
  if (subagents.has(agentId)) return 'subagent'
  const listed = (await $.agent.list().catch(() => [])).some(agent => agent.id === agentId)
  if (listed || workflow.size === 0) {
    subagents.add(agentId)
    return 'subagent'
  }
  await addWorkflowAgent($, agentId)
  return 'workflow'
}

function workflowAgentsOf($: $): Promise<Set<string>> {
  const loading = (workflowAgents ??= $.state.get(WORKFLOW_AGENTS).then(({ value }) => new Set(Array.isArray(value) ? value : [])))
  // A failed read is tried again by the next caller.
  loading.catch(() => {
    if (workflowAgents === loading) workflowAgents = undefined
  })
  return loading
}

async function addWorkflowAgent($: $, agentId: string): Promise<void> {
  const workflow = await workflowAgentsOf($)
  if (workflow.has(agentId)) return
  workflow.add(agentId)
  for (const old of workflow) {
    if (workflow.size <= MAX_WORKFLOW_AGENTS) break
    workflow.delete(old)
  }
  await $.state.set(WORKFLOW_AGENTS, [...workflow]).catch(error => $.ui.log(`session-trail: cannot keep the workflow agents: ${message(error)}`, { to: 'debug' }))
}

// ---------------------------------------------------------------------------
// Bash

/** What a Bash call holds from before it ran: where it runs and, unless it is read-only, git's view of each worktree there. */
type BashCall = {
  session: string
  dirs: string[]
  /** What the classifier reads that it writes; null for a read-only command. */
  writes: Writes | null
  /** Each file it names as written, as it was before; absent when there was none. */
  stamps: Map<string, string>
  /** Each directory's place before the command ran; null where it did not exist. */
  places: Map<string, Place | null>
  /** Each worktree's tracked state, by root; null where git did not answer. */
  snapshots: Map<string, Snapshot | null>
}

/** Where a Bash call runs, read before it runs: the session's directory, a subagent's own inside its hook. */
async function bashCall($: $, command: string, isReadOnly: boolean): Promise<BashCall> {
  const [session, dir, home] = await Promise.all([$.session.id(), $.session.cwd().catch(() => undefined), homeOf($)])
  const cwd = dir === undefined ? undefined : paths($).normalize(dir)
  const temp = await mountedTemp($)
  const dirs = commandDirs(command, cwd).map(path => fromTemp(path, temp)).filter(path => paths($).isAbsolute(path))
  const read = isReadOnly ? null : commandWrites(command, cwd, home)
  const writes = read && { ...read, paths: read.paths.map(path => fromTemp(path, temp)) }
  const stamps = new Map<string, string>()
  const places = new Map<string, Place | null>()
  const snapshots = new Map<string, Snapshot | null>()
  if (writes !== null) {
    await Promise.all(
      writes.paths.map(async path => {
        const stamp = await stampOf($, path)
        if (stamp !== undefined) stamps.set(path, stamp)
      }),
    )
    for (const dir of dirs) places.set(dir, await placeOf($, dir))
    const roots = new Set([...places.values()].filter(place => place?.repo != null).map(place => (place as Place).path))
    await Promise.all([...roots].map(async root => snapshots.set(root, await snapshot($, root))))
  }
  return { session, dirs, writes, stamps, places, snapshots }
}

/** What tells that a file changed; undefined when `path` is not a file. */
async function stampOf($: $, path: string): Promise<string | undefined> {
  const stat = await $.fs.stat(path).catch(() => undefined)
  return stat?.kind === 'file' ? `${stat.mtimeMs} ${stat.size}` : undefined
}

/**
 * What a Bash call did in each place it ran in, once it ran. In a worktree
 * that was there before, a write is a change of git's view; in one the
 * command made (a clone), a tracked file that differs from `HEAD`; where git
 * cannot tell, or outside git, what the classifier reads in the command.
 */
async function bashWorks($: $, call: BashCall, readOnly: boolean, others: ReadonlySet<string>): Promise<Work[]> {
  const works: Work[] = []
  let classified: ((path: string) => boolean) | undefined
  const classifier = (path: string) => (classified ??= writtenIn(call.writes))(path)
  for (const dir of call.dirs) {
    const place = await placeOf($, dir)
    if (place === null || works.some(work => work.path === place.path)) continue
    const wrote = readOnly
      ? false
      : place.repo === null
        ? classifier(place.path)
        : await wroteInWorktree($, call, dir, place, classifier, others)
    works.push({ ...place, kind: wrote ? 'write' : 'read' })
  }
  return readOnly ? works : withNamedFiles($, call, works)
}

/**
 * `works` with the files the command names outside git and that it created or
 * changed, whichever folder it ran in: a folder it did not run in comes first, so that where it
 * ran stays the latest.
 */
async function withNamedFiles($: $, call: BashCall, works: Work[]): Promise<Work[]> {
  const named = new Map<string, { place: Place; files: string[] }>()
  for (const path of call.writes?.paths ?? []) {
    const stamp = await stampOf($, path)
    if (stamp === undefined || stamp === call.stamps.get(path)) continue
    const place = await placeOf($, paths($).parent(path))
    if (place === null || place.repo !== null) continue
    const found = named.get(place.path) ?? { place, files: [] }
    named.set(place.path, { place, files: [...found.files, path] })
  }
  const elsewhere = [...named.values()]
    .filter(({ place }) => !works.some(work => work.path === place.path))
    .map(({ place, files }): Work => ({ ...place, kind: 'write', files }))
  return [
    ...elsewhere,
    ...works.map((work): Work => {
      const found = named.get(work.path)
      return found === undefined ? work : { ...work, kind: 'write', files: found.files }
    }),
  ]
}

async function wroteInWorktree(
  $: $,
  call: BashCall,
  dir: string,
  place: Place,
  classifier: (path: string) => boolean,
  others: ReadonlySet<string>,
): Promise<boolean> {
  const prior = call.places.get(dir)
  // A folder that became a worktree: a `git init`, a clone into it.
  if (prior?.repo === null) return classifier(place.path)
  const before = prior === null || prior === undefined || prior.path !== place.path ? undefined : call.snapshots.get(place.path)
  const after = await snapshot($, place.path)
  if (before === null || after === null) return classifier(place.path)
  // The files others wrote, by their path from the root, as git names them.
  const inside = [...others].filter(path => path.startsWith(`${place.path}/`)).map(path => path.slice(place.path.length + 1))
  return wroteIn(before, after, inside)
}

/**
 * The places a command line writes in as the classifier reads it: those
 * holding a path it writes, or under one, every one when it may write a
 * place it does not name.
 */
function writtenIn(writes: Writes | null): (path: string) => boolean {
  if (writes === null) return () => false
  const { paths, elsewhere } = writes
  if (elsewhere) return () => true
  // A root (`/`, `C:/`) already ends with its separator.
  return root =>
    paths.some(path => path === root || path.startsWith(`${root}/`) || root.startsWith(path.endsWith('/') ? path : `${path}/`))
}

// ---------------------------------------------------------------------------
// Files and searches

/** Records a read or write of `file`, a path the tool took, in the place of the folder holding it. */
function fileWork($: $, file: string, kind: Work['kind'], agentId: string | undefined): void {
  const cwd = $.session.cwd()
  cwd.catch(() => undefined)
  record($, $.session.id(), agentOf($, agentId), async () => {
    const sys = paths($)
    const path = resolveDir(sys.normalize(await cwd), sys.normalize(file))
    const place = path === undefined ? null : await placeOf($, sys.parent(path))
    if (place === null) return []
    return [{ ...place, kind, ...(kind === 'write' && { files: [path as string] }) }]
  })
}

/** Records a search of `given`, a folder or a file, or of the loop's directory when none is given. */
function searchWork($: $, given: unknown, agentId: string | undefined): void {
  const cwd = $.session.cwd()
  cwd.catch(() => undefined)
  record($, $.session.id(), agentOf($, agentId), async () => {
    const sys = paths($)
    const dir = sys.normalize(await cwd)
    const path = typeof given === 'string' && given !== '' ? resolveDir(dir, sys.normalize(given)) : dir
    if (path === undefined) return []
    const isFile = (await $.fs.stat(path).catch(() => undefined))?.kind === 'file'
    const place = await placeOf($, isFile ? sys.parent(path) : path)
    return place === null ? [] : [{ ...place, kind: 'read' }]
  })
}

// ---------------------------------------------------------------------------
// The trail

/**
 * Queues the works of a call, which `works` finds once the changes asked
 * before it are applied: dated then, of `agent`, and dropped when the
 * session left the conversation the call ran in (`session`) meanwhile.
 */
function record($: $, session: Promise<string>, agent: Promise<TrailAgent>, works: () => Promise<Work[]>): void {
  // Handled when its turn comes, below.
  session.catch(() => undefined)
  agent.catch(() => undefined)
  void change($, async (entries, now, trail) => {
    if ((await session) !== trail) return entries
    const list = await works()
    return list.length === 0 ? entries : worked(entries, list, await agent, now)
  })
}

/** Queues a new reading of the session's directory, read at once: the hook's directory is the session's on the main thread. */
function locate($: $): void {
  const asked = $.session.cwd()
  asked.catch(() => undefined)
  void change($, async (entries, now) => located(entries, await placeOf($, paths($).normalize(await asked)), now))
}

/**
 * Queues the removal of the entries whose folder is gone (a worktree
 * removed, a folder deleted), saved at once: what is no longer there is no
 * place to go back to. The active entry stays while the session's directory
 * exists.
 */
function dropVanished($: $): void {
  const asked = $.session.cwd()
  asked.catch(() => undefined)
  void change($, async entries => {
    const exists = (path: string) => $.fs.exists(path).catch(() => true)
    const here = await asked.then(cwd => exists(cwd), () => false)
    const kept = await Promise.all(entries.map(async entry => (entry.active && here) || (await exists(entry.path))))
    const left = await Promise.all(
      entries
        .filter((_, i) => kept[i])
        .map(async entry => {
          if (entry.files === undefined) return entry
          const there = await Promise.all(entry.files.map(exists))
          if (there.every(Boolean)) return entry
          const { files, ...rest } = entry
          const still = files.filter((_, i) => there[i])
          return still.length === 0 ? rest : { ...rest, files: still }
        }),
    )
    return left.length === entries.length && left.every((entry, i) => entry === entries[i]) ? entries : left
  }).then(() => flush($))
}

/** `$.sessionTrail.close`: answered once the trail holds the change. */
async function close($: $, path: unknown): Promise<boolean> {
  if (typeof path !== 'string') return false
  let found = false
  await change($, entries => {
    const result = closed(entries, path)
    found = result.found
    return result.entries
  })
  return found
}

/**
 * Queues `edit` of the current conversation's trail (`session` its id),
 * published when it changes. Resolves once applied, and never rejects.
 */
function change(
  $: $,
  edit: (entries: readonly TrailEntry[], now: number, session: string) => readonly TrailEntry[] | Promise<readonly TrailEntry[]>,
): Promise<void> {
  queue = queue
    .then(async () => {
      const trail = await current($)
      const entries = await edit(trail.entries, await $.clock.now(), trail.session)
      if (entries === trail.entries) return
      held = { session: trail.session, entries: [...entries] }
      await $.state.set(TRAIL, held)
      scheduleSave($)
    })
    .catch(error => $.ui.log(`session-trail: cannot update the trail: ${message(error)}`, { to: 'debug' }))
  return queue
}

/**
 * The trail of the conversation the session is in now. Another than the one
 * held: the one held is saved, and the other taken back from the state (this
 * mod reloaded) or the store (a resume), else started empty, and published.
 */
async function current($: $): Promise<Trail> {
  const session = await $.session.id()
  if (held?.session === session) return held
  if (held !== undefined && dirty) await trySave($, held)
  dirty = false
  saving?.cancel()
  saving = undefined
  const { value } = await $.state.get(TRAIL)
  if (value?.session === session) {
    held = value
    // Changes made before the reload may not be saved yet.
    scheduleSave($)
    return value
  }
  const trail: Trail = { session, entries: await saved($, session) }
  held = trail
  await $.state.set(TRAIL, trail)
  return trail
}

function scheduleSave($: $): void {
  dirty = true
  if (saving !== undefined) return
  saving = $.clock.after(SAVE_DELAY_MS, () => {
    saving = undefined
    void flush($)
  })
}

/** Saves the trail held if it changed since its last save, behind the changes queued. Never rejects. */
function flush($: $): Promise<void> {
  queue = queue.then(async () => {
    if (dirty && held !== undefined && (await trySave($, held))) dirty = false
  })
  return queue
}

/** Saves `trail`; a failure is told to the person once per load, since a resume will then not bring the trail back. */
async function trySave($: $, trail: Trail): Promise<boolean> {
  try {
    if (trail.entries.length > 0) await changeSaves($, trail.session, saves => ({ ...saves, [trail.session]: { entries: trail.entries, at: 0 } }))
    return true
  } catch (error) {
    $.ui.log(`session-trail: cannot save the trail: ${message(error)}`, { to: 'debug' })
    if (!toldSaveFailed) {
      toldSaveFailed = true
      $.ui.toast(`session-trail: cannot save this conversation's trail (${message(error)}); a resume will not bring it back`)
    }
    return false
  }
}

/**
 * Writes the trails saved as `change` leaves them, `keep`'s dated now, the
 * rest fitted within the budget (`fitted`). The key is written only at the
 * version read: another session's write meanwhile makes it read again.
 */
async function changeSaves($: $, keep: string | undefined, change: (saves: Saves) => Saves): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [now, { value, version }] = await Promise.all([$.clock.now(), $.store.get(TRAILS, { isVersioned: true })])
    const before = isSaves(value) ? value : {}
    const changed = change(before)
    if (keep !== undefined && changed[keep] !== undefined) changed[keep] = { ...(changed[keep] as Saves[string]), at: now }
    const next = fitted(changed, now, keep)
    if (JSON.stringify(next) === JSON.stringify(before)) return
    if ((await $.store.set(TRAILS, next, { ifVersion: version })).isSet) return
  }
  throw new Error('other sessions kept saving meanwhile')
}

const isSaves = (value: unknown): value is Saves => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The trail saved for a conversation; none when it was never saved, or as something else. */
async function saved($: $, session: string): Promise<TrailEntry[]> {
  const value: unknown = await $.store.get(TRAILS).catch(() => undefined)
  const entries = isSaves(value) ? (value[session] as Partial<Saves[string]> | undefined)?.entries : undefined
  return Array.isArray(entries) ? entries.filter(isEntry).map(entry => ({ ...entry, active: false })) : []
}

const isEntry = (value: unknown): value is TrailEntry => {
  const entry = value as Partial<TrailEntry> | null
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof entry.path === 'string' &&
    (entry.repo === null || typeof entry.repo === 'string') &&
    Array.isArray(entry.readers) &&
    Array.isArray(entry.writers) &&
    (entry.files === undefined || Array.isArray(entry.files)) &&
    typeof entry.firstAt === 'number' &&
    typeof entry.lastAt === 'number'
  )
}

/** Drops the trails saved more than 30 days ago, and those past the budget. */
async function prune($: $): Promise<void> {
  try {
    await changeSaves($, undefined, saves => saves)
    // The keys of a development layout, one per conversation, which the budget does not count.
    for (const key of await $.store.keys()) if (key.startsWith('trail:')) await $.store.delete(key)
  } catch (error) {
    $.ui.log(`session-trail: cannot prune the trails saved: ${message(error)}`, { to: 'debug' })
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
