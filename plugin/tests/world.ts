// A fake world beneath the mod: the session, its directory, the disk, git
// repositories whose tracked state a test changes, and the tools, whose
// effects a test gives per command.

import type { On } from 'claude-code'
import { type Engine, type MockClock, type Plugin, mock } from 'claude-code/testing'
import type { Saves } from '../hooks/rules'
import type { Trail, TrailAgent, TrailEntry } from '../types'

/** Whether the tests run on Windows, told by how this file's URL spells its path. */
const ON_WINDOWS = /^file:\/\/\/[A-Za-z]:/.test((import.meta as { url?: string }).url ?? '')

/**
 * Whether the engine's spelling of a path is a test's. On Windows the engine
 * resolves a path before a hook sees it, `/lab/x` becoming `C:\lab\x` on the
 * current drive: the drive and the separators are left out.
 */
export function samePath(engine: string | undefined, given: string): boolean {
  return engine !== undefined && plain(engine) === plain(given)
}

export const plain = (path: string) => (ON_WINDOWS ? path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/') : path)

/**
 * A git worktree's state as `git status` and `git diff` tell it: `HEAD`, the
 * files staged (by index object) and the files changed but not staged (by
 * contents). Untracked files are not git's business here.
 */
export type Repo = {
  repo: string
  head: string
  branch: string
  staged: Record<string, string>
  unstaged: Record<string, string>
}

export type World = {
  clock: MockClock
  session: { id: string; cwd: string }
  /** The directories and files that exist. */
  disk: Set<string>
  /** When a file was last written (0 when left out), and where a link leads. */
  mtimes: Map<string, number>
  links: Map<string, string>
  /** The git worktrees, by root. */
  repos: Map<string, Repo>
  /** What each command does when it runs, by its text. */
  effects: Map<string, () => unknown>
  /** The commands Claude Code holds read-only. */
  readOnly: Set<string>
  /** The commands refused beneath the mod, and those that fail once run. */
  fails: Map<string, 'deny' | 'error'>
  /** The git commands run, each as its arguments then where it ran. */
  gitRuns: string[]
  /** The store's keys written, in order, and those deleted after a `-`. */
  saves: string[]
  /** The trails last saved. */
  saved: () => Saves | undefined
  /** Whether the store refuses writes, as one past its limit does. */
  store: { isFull: boolean }
  /** The toasts shown, in order. */
  toasts: string[]
  /** The agents the engine lists: the subagents started. */
  listed: string[]
  /** The trail last published, once the changes queued are applied. */
  trail: () => Promise<Trail | undefined>
}

/** A worktree at `root` of the repository whose common git directory is `repo`, clean on `main`. */
export function worktree(w: World, root: string, repo = `${root}/.git`): Repo {
  const state: Repo = { repo, head: 'c1', branch: 'main', staged: {}, unstaged: {} }
  w.repos.set(root, state)
  w.disk.add(root)
  return state
}

export function world(on: On, store: Record<string, unknown> = {}): World {
  const clock = mock.clock(on, { now: 1_000_000 })
  const saves: string[] = []
  const values: unknown[] = []
  const full = { isFull: false }
  // Ahead of the store's mock, which answers.
  on('store.set', { key: /./ }, (_, e, next) => {
    if (full.isFull) return { deny: 'the store is full' }
    saves.push(e.key)
    values.push(e.value)
    return next(e)
  })
  on('store.delete', { key: /./ }, (_, e, next) => {
    saves.push(`-${e.key}`)
    return next(e)
  })
  mock.store(on, store)
  mock.env(on, { HOME: '/home/me', TMPDIR: '/tmp', CLAUDE_CODE_TMPDIR: '/var/tmp', TMP: '/tmp', TEMP: '/home/me/AppData/Temp' })
  const session = { id: 'session-1', cwd: '/tmp' }
  const disk = new Set<string>(['/tmp'])
  const mtimes = new Map<string, number>()
  const links = new Map<string, string>()
  const repos = new Map<string, Repo>()
  const effects = new Map<string, () => unknown>()
  const toasts: string[] = []
  const listed: string[] = []
  const readOnly = new Set<string>()
  const fails = new Map<string, 'deny' | 'error'>()
  const gitRuns: string[] = []
  const trails: Trail[] = []

  // What lies under a worktree's root exists while the root does: its files and folders.
  const inside = (path: string, root: string) => plain(path).startsWith(`${plain(root)}/`)
  const exists = (path: string) =>
    [...disk].some(known => samePath(path, known)) || [...repos.keys()].some(root => disk.has(root) && inside(path, root))
  const rootOf = (dir: string | undefined) =>
    [...repos.keys()].find(root => dir !== undefined && disk.has(root) && (samePath(dir, root) || inside(dir, root)))

  on('session.id', () => ({ value: session.id }))
  on('session.cwd', () => ({ value: session.cwd }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }) as never)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('agent.list', () => ({
    value: listed.map(id => ({ id, description: id, type: 'general-purpose', status: 'running', kind: 'local_agent' })),
  }) as never)
  on('tool.check', () => ({ decision: 'allow' }) as never)
  on('fs.exists', (_, e) => ({ value: exists(e.path) }))
  on('fs.stat', (_, e) => {
    if (!exists(e.path)) throw new Error(`ENOENT: ${e.path}`)
    const kind = /\.\w+$/.test(e.path) ? 'file' : 'dir'
    const of = <T>(known: Map<string, T>) => [...known].find(([path]) => samePath(e.path, path))?.[1]
    return { value: { kind, size: 0, mtimeMs: of(mtimes) ?? 0, isLink: false, realPath: of(links) ?? e.path } } as never
  })
  on('process.run', (_, e) => {
    const [program, ...args] = e.argv
    const cwd = e.init?.cwd
    const answer = (stdout: string, exitCode = 0) => ({
      value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    })
    if (program !== 'git') return answer('', 127)
    const line = args.filter(arg => arg !== '--no-optional-locks').join(' ')
    gitRuns.push(`${line} @ ${cwd}`)
    const root = rootOf(cwd)
    const repo = root === undefined ? undefined : repos.get(root)
    if (root === undefined || repo === undefined) return answer('', 128)
    if (line.startsWith('rev-parse --path-format=absolute')) return answer(`${root}\n${repo.repo}\n`)
    if (line.startsWith('status --porcelain=v2')) {
      const entries = [...new Set([...Object.keys(repo.staged), ...Object.keys(repo.unstaged)])].map(file => {
        const x = file in repo.staged ? 'M' : '.'
        const y = file in repo.unstaged ? 'M' : '.'
        return `1 ${x}${y} N... 100644 100644 100644 h0 ${repo.staged[file] ?? 'h0'} ${file}`
      })
      // The upstream's lines, which a fetch changes, are not the worktree's.
      const header = [`# branch.oid ${repo.head}`, `# branch.head ${repo.branch}`, `# branch.upstream origin/${repo.branch}`, `# branch.ab +${gitRuns.length} -0`]
      return answer([...header, ...entries].map(item => `${item}\0`).join(''))
    }
    if (line.startsWith('hash-object --no-filters --stdin-paths')) {
      const paths = (e.init?.stdin ?? '').split('\n').filter(Boolean)
      return answer(paths.map(path => `blob(${repo.unstaged[path] ?? ''})\n`).join(''))
    }
    return answer('', 1)
  })
  on('state.set', { plugin: 'session-trail', key: 'trail' }, (_, e, next) => {
    trails.push(e.value)
    return next(e)
  })
  on('agent.spawn', (_, e) => {
    if (e.workflow === undefined) listed.push(e.description ?? '')
    return { model: 'm', agentId: e.description } as never
  })
  // The tools beneath the mod: a file under a `fail` directory errors; a command does what `effects` says.
  on('tool.run', async (_, e) => {
    const file = (e as { file_path?: string }).file_path ?? ''
    const command = (e as { command?: string }).command
    if (command !== undefined && fails.get(command) === 'deny') return { deny: 'refused' }
    if (command !== undefined) await effects.get(command)?.()
    if (file.includes('/fail/') || (command !== undefined && fails.get(command) === 'error')) {
      return { isError: true, result: 'failed', text: 'failed' } as never
    }
    return (command !== undefined && readOnly.has(command) ? { result: {}, isReadOnly: true } : { result: {} }) as never
  })

  return {
    clock,
    session,
    disk,
    mtimes,
    links,
    repos,
    effects,
    readOnly,
    fails,
    gitRuns,
    saves,
    saved: () => values.at(-1) as Saves | undefined,
    store: full,
    toasts,
    listed,
    trail: async () => {
      await clock.settle()
      return trails.at(-1)
    },
  }
}

export const START = { cwd: '/', surface: null, isInteractive: false } as const

let calls = 0

/** Runs a Bash command as the model's call, through its permission check, in the loop `agentId`. */
export async function bash($: Engine, w: World, command: string, agentId?: string): Promise<void> {
  const tool_use_id = `toolu-${++calls}`
  await $.tool.check({ tool: 'Bash', input: { command }, tool_use_id, ...(w.readOnly.has(command) ? { isReadOnly: true } : {}) } as never)
  await $.tool.run({ tool: 'Bash', command, tool_use_id, agentId } as never)
}

export async function edit($: Engine, file: string, agentId?: string): Promise<void> {
  await $.tool.run({ tool: 'Edit', file_path: file, old_string: 'a', new_string: 'b', tool_use_id: `toolu-${++calls}`, agentId } as never)
}

export async function read($: Engine, file: string, agentId?: string): Promise<void> {
  await $.tool.run({ tool: 'Read', file_path: file, tool_use_id: `toolu-${++calls}`, agentId } as never)
}

/** Starts the agent `agentId` from the loop `parentAgentId`, by a workflow's `agent()` when `workflow` is set. */
export async function spawn($: Engine, agentId: string, workflow: boolean, parentAgentId?: string): Promise<void> {
  await $.agent.spawn({
    tool_use_id: 'toolu-spawn',
    prompt: 'p',
    description: agentId,
    subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'm',
    background: true,
    fork: false,
    parentAgentId,
    ...(workflow ? { workflow: { runId: 'wf_1', agentIndex: 1 } } : {}),
  } as never)
}

/** An entry as the trail lists it. */
export function entry(
  path: string,
  at: number,
  { repo = `${path}/.git`, readers = [], writers = [], firstAt = at, active = false }: Partial<Omit<TrailEntry, 'path' | 'lastAt'>> & { readers?: TrailAgent[]; writers?: TrailAgent[] } = {},
): TrailEntry {
  return { path, repo, readers, writers, firstAt, lastAt: at, active }
}

/** Each entry's path and what was done there: `r` read, `w` written. */
export async function done(w: World): Promise<Record<string, string>> {
  const trail = await w.trail()
  return Object.fromEntries(
    (trail?.entries ?? []).map(it => [it.path, `${it.readers.length > 0 ? 'r' : ''}${it.writers.length > 0 ? 'w' : ''}`]),
  )
}

/** Another mod calling `$.sessionTrail.close`, as the cockpit would: the test runs its `close` command. */
export const caller: Plugin = {
  name: 'caller',
  register: on => {
    on('command.run', { command: 'close' }, async ($, e) => ({ text: JSON.stringify(await $.sessionTrail.close({ path: e.args })) }))
  },
}

const COMPOSER = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const

/** What `$.sessionTrail.close(path)` answers, asked by the `caller` mod. */
export async function close($: Engine, path: string): Promise<unknown> {
  const { text } = await $.command.run({ command: 'close', args: path, ...COMPOSER })
  return JSON.parse(text ?? 'null')
}

/** What `/session-trail` prints. */
export async function show($: Engine): Promise<string | undefined> {
  return (await $.command.run({ command: 'session-trail', args: '', ...COMPOSER })).text
}

/**
 * A swap of the conversation (`/clear`, a resume) to `id`, as these tests can
 * raise it. The kit cannot raise `session.load`, whose `{ id }` only the
 * engine answers: the new id meets the mod at the next turn instead, which
 * enters it the same way.
 */
export async function swap($: Engine, w: World, id: string): Promise<void> {
  await $.session.end({ reason: 'clear', sessionId: w.session.id, resume: {} } as never)
  w.session.id = id
  await $.turn.start({ text: '', turnId: `swap-${id}` })
}
