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
//
// The hooks sit at `tool.run`, behind the permission check: a refused call
// costs no git command, and the state before a command is taken when it is
// about to run, not before a person answered its prompt.
//
// The trail belongs to the conversation: a `/clear` or a resume starts
// another, and the one left is saved in the store for a resume, for 30 days.
// A reload of this mod takes the trail back from its state.

import type { EngineInterface, Register, Timer } from 'claude-code'
import type { SessionTrail, Trail, TrailAgent, TrailEntry } from '../types'
import { placeOf, snapshot } from './git'
import { KEEP_MS, type Place, type Snapshot, type Work, closed, describe, located, worked, wroteIn } from './rules'
import { commandDirs, resolveDir } from './shell'
import { home as homeOf, paths } from './system'
import { commandWrites } from './writes'

type $ = EngineInterface

const TRAIL = { plugin: 'session-trail', key: 'trail' } as const
const COMMAND = 'session-trail'
/** The store's key of a conversation's trail is this prefix and its session id. */
const PREFIX = 'trail:'
/** How long a change waits before the trail is saved: the store is one file all sessions rewrite. */
const SAVE_DELAY_MS = 10_000

/** The noun as `engine.create` adds it; this mod's hook answers its calls, so a call gets this only when that hook fails. */
const STUB: SessionTrail = { close: async () => false }

type Saved = { entries: TrailEntry[]; at: number }

// The current conversation's trail, and the changes to it applied one at a
// time, in the order they were asked. A reload starts them over: the trail
// is then taken back from the state.
let held: Trail | undefined
let queue: Promise<void> = Promise.resolve()
/** Whether `held` changed since it was last saved, and the save waiting. */
let dirty = false
let saving: Timer | undefined

/** The loops of a workflow, by `agentId`: those its script's `agent()` started, and those started from one of them. */
const workflowAgents = new Set<string>()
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
    void purge($)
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
    if (e.agentId === undefined) locate($)
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    const ofWorkflow = e.workflow !== undefined || (e.parentAgentId !== undefined && workflowAgents.has(e.parentAgentId))
    if (ofWorkflow && result.agentId !== undefined) workflowAgents.add(result.agentId)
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
    const call = await bashCall($, e.command, isReadOnly).catch(() => undefined)
    const result = await next(e)
    // A command refused beneath never ran. One that failed ran all the same,
    // and may have written before it failed.
    if (call !== undefined && result.deny === undefined) {
      // Read before the answer goes back: the model's next call must not count as this one's change.
      const works = await bashWorks($, e.command, call, isReadOnly || result.isReadOnly === true).catch(() => [])
      record($, Promise.resolve(call.session), agentOf(e.agentId), async () => works)
    }
    if (e.agentId === undefined) locate($)
    return result
  })
  on('tool.run', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined && result.isError !== true) {
      fileWork($, e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path, 'write', e.agentId)
    }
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
    let text = ''
    await change($, (entries, now) => {
      text = describe(entries, now)
      return entries
    })
    return { text, isTextDisplayOnly: true }
  })
}

/** The kind of loop: none is the main thread, one of a workflow is the workflow's, any other a subagent. */
function agentOf(agentId: string | undefined): TrailAgent {
  if (agentId === undefined) return 'main'
  return workflowAgents.has(agentId) ? 'workflow' : 'subagent'
}

// ---------------------------------------------------------------------------
// Bash

/** What a Bash call holds from before it ran: where it runs and, unless it is read-only, git's view of each worktree there. */
type BashCall = {
  session: string
  cwd: string | undefined
  home: string | undefined
  dirs: string[]
  /** Each directory's place before the command ran; null where it did not exist. */
  places: Map<string, Place | null>
  /** Each worktree's tracked state, by root; null where git did not answer. */
  snapshots: Map<string, Snapshot | null>
}

/** Where a Bash call runs, read before it runs: the session's directory, a subagent's own inside its hook. */
async function bashCall($: $, command: string, isReadOnly: boolean): Promise<BashCall> {
  const [session, dir, home] = await Promise.all([$.session.id(), $.session.cwd().catch(() => undefined), homeOf($)])
  const cwd = dir === undefined ? undefined : paths($).normalize(dir)
  const dirs = commandDirs(command, cwd).filter(path => paths($).isAbsolute(path))
  const places = new Map<string, Place | null>()
  const snapshots = new Map<string, Snapshot | null>()
  if (!isReadOnly) {
    for (const dir of dirs) places.set(dir, await placeOf($, dir))
    const roots = new Set([...places.values()].filter(place => place?.repo != null).map(place => (place as Place).path))
    await Promise.all([...roots].map(async root => snapshots.set(root, await snapshot($, root))))
  }
  return { session, cwd, home, dirs, places, snapshots }
}

/**
 * What a Bash call did in each place it ran in, once it ran. In a worktree
 * that was there before, a write is a change of git's view; in one the
 * command made (a clone), a tracked file that differs from `HEAD`; where git
 * cannot tell, or outside git, what the classifier reads in the command.
 */
async function bashWorks($: $, command: string, call: BashCall, readOnly: boolean): Promise<Work[]> {
  const works: Work[] = []
  let classified: ((path: string) => boolean) | undefined
  const classifier = (path: string) => (classified ??= writtenIn(command, call.cwd, call.home))(path)
  for (const dir of call.dirs) {
    const place = await placeOf($, dir)
    if (place === null || works.some(work => work.path === place.path)) continue
    const wrote = readOnly ? false : place.repo === null ? classifier(place.path) : await wroteInWorktree($, call, dir, place, classifier)
    works.push({ ...place, kind: wrote ? 'write' : 'read' })
  }
  return works
}

async function wroteInWorktree($: $, call: BashCall, dir: string, place: Place, classifier: (path: string) => boolean): Promise<boolean> {
  const prior = call.places.get(dir)
  // A folder that became a worktree: a `git init`, a clone into it.
  if (prior?.repo === null) return classifier(place.path)
  const before = prior === null || prior === undefined || prior.path !== place.path ? undefined : call.snapshots.get(place.path)
  const after = await snapshot($, place.path)
  if (before === null || after === null) return classifier(place.path)
  return wroteIn(before, after)
}

/**
 * The places a command line writes in as the classifier reads it: those
 * holding a path it writes, or under one, every one when it may write a
 * place it does not name.
 */
function writtenIn(command: string, cwd: string | undefined, home: string | undefined): (path: string) => boolean {
  const { paths, elsewhere } = commandWrites(command, cwd, home)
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
  record($, $.session.id(), agentOf(agentId), async () => {
    const sys = paths($)
    const path = resolveDir(sys.normalize(await cwd), sys.normalize(file))
    const place = path === undefined ? null : await placeOf($, sys.parent(path))
    return place === null ? [] : [{ ...place, kind }]
  })
}

/** Records a search of `given`, a folder or a file, or of the loop's directory when none is given. */
function searchWork($: $, given: unknown, agentId: string | undefined): void {
  const cwd = $.session.cwd()
  cwd.catch(() => undefined)
  record($, $.session.id(), agentOf(agentId), async () => {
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
function record($: $, session: Promise<string>, agent: TrailAgent, works: () => Promise<Work[]>): void {
  // Handled when its turn comes, below.
  session.catch(() => undefined)
  void change($, async (entries, now, trail) => {
    if ((await session) !== trail) return entries
    const list = await works()
    return list.length === 0 ? entries : worked(entries, list, agent, now)
  })
}

/** Queues a new reading of the session's directory, read at once: the hook's directory is the session's on the main thread. */
function locate($: $): void {
  const asked = $.session.cwd()
  asked.catch(() => undefined)
  void change($, async (entries, now) => located(entries, await placeOf($, paths($).normalize(await asked)), now))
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
  if (held !== undefined && dirty) await save($, held)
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
  queue = queue
    .then(async () => {
      if (!dirty || held === undefined) return
      await save($, held)
      dirty = false
    })
    .catch(error => $.ui.log(`session-trail: cannot save the trail: ${message(error)}`, { to: 'debug' }))
  return queue
}

async function save($: $, trail: Trail): Promise<void> {
  if (trail.entries.length === 0) return
  await $.store.set(`${PREFIX}${trail.session}`, { entries: trail.entries, at: await $.clock.now() } satisfies Saved)
}

/** The trail saved for a conversation; none when it was never saved, or as something else. */
async function saved($: $, session: string): Promise<TrailEntry[]> {
  const value = (await $.store.get(`${PREFIX}${session}`).catch(() => undefined)) as Partial<Saved> | undefined
  return Array.isArray(value?.entries) ? value.entries.filter(isEntry).map(entry => ({ ...entry, active: false })) : []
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
    typeof entry.firstAt === 'number' &&
    typeof entry.lastAt === 'number'
  )
}

/** Deletes the trails saved more than 30 days ago. */
async function purge($: $): Promise<void> {
  try {
    const now = await $.clock.now()
    for (const key of await $.store.keys()) {
      if (!key.startsWith(PREFIX)) continue
      const value = (await $.store.get(key)) as Partial<Saved> | undefined
      if (typeof value?.at !== 'number' || now - value.at > KEEP_MS) await $.store.delete(key)
    }
  } catch (error) {
    $.ui.log(`session-trail: cannot purge old trails: ${message(error)}`, { to: 'debug' })
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
