// The trail: where the session read and wrote, who did, when, and where it is now.

import type { On } from 'claude-code'
import { type Engine, expect, test } from 'claude-code/testing'
import { MAX_ENTRIES } from '../hooks/rules'
import { fromTemp } from '../hooks/system'
import type { TrailEntry } from '../types'
import { START, type World, bash, caller, close, done, edit, entry, plain, read, show, spawn, swap, world, worktree } from './world'

const MAIN = '/lab/repo/main'
const FEATURE = '/lab/repo/feature'
const LIB = '/lab/lib'

/** A world whose session sits in `/tmp`, outside git, with the worktrees `MAIN` and `FEATURE`. */
async function started($: Engine, on: On): Promise<World> {
  const w = world(on)
  worktree(w, MAIN)
  worktree(w, FEATURE)
  await $.session.start(START)
  return w
}

const entries = async (w: World): Promise<TrailEntry[]> => (await w.trail())?.entries ?? []

// ---------------------------------------------------------------------------
// Files

test("an Edit marks its file's worktree as written, a Read as read, the latest first", async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  worktree(w, FEATURE)
  w.session.cwd = MAIN
  await $.session.start(START)

  await read($, `${MAIN}/src/a.ts`)
  await w.clock.advance(1_000)
  await edit($, `${FEATURE}/b.ts`)
  await w.clock.advance(1_000)
  await $.tool.run({ tool: 'Write', file_path: `${FEATURE}/docs/c.md`, content: '', tool_use_id: 'w-1' } as never)

  expect(await entries(w)).toEqual([
    entry(FEATURE, 1_002_000, { writers: ['main'], firstAt: 1_001_000 }),
    entry(MAIN, 1_000_000, { readers: ['main'], active: true }),
  ])
})

test('a file outside git marks its folder; a failed call marks nothing', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/notes')

  await edit($, `${MAIN}/fail/a.ts`)
  await read($, '/home/me/notes/todo.md')
  await $.tool.run({ tool: 'NotebookEdit', notebook_path: '/home/me/notes/n.ipynb', new_source: '', tool_use_id: 'n-1' } as never)

  expect(await done(w)).toEqual({ '/home/me/notes': 'rw', '/tmp': '' })
  expect((await entries(w))[0]?.repo).toBeNull()
})

test('a search marks the folder it searches, or the one holding the file it searches', async ($, on) => {
  const w = await started($, on)

  await $.tool.run({ tool: 'Grep', pattern: 'x', path: `${MAIN}/src`, tool_use_id: 'g-1' } as never)
  await $.tool.run({ tool: 'Glob', pattern: '*.ts', path: `${FEATURE}/a.ts`, tool_use_id: 'g-2' } as never)
  await $.tool.run({ tool: 'LSP', operation: 'hover', filePath: `${FEATURE}/b.ts`, line: 1, character: 1, tool_use_id: 'l-1' } as never)

  expect(await done(w)).toEqual({ [FEATURE]: 'r', [MAIN]: 'r', '/tmp': '' })
})

// ---------------------------------------------------------------------------
// Who

test("each entry keeps who read and who wrote there: main, a subagent, a workflow's agent", async ($, on) => {
  const w = await started($, on)
  await spawn($, 'agent-wf', true)
  await spawn($, 'agent-sub', false)
  // Started from a workflow's loop, at any depth: the workflow's too.
  await spawn($, 'agent-wf-child', false, 'agent-wf')
  await spawn($, 'agent-wf-grandchild', false, 'agent-wf-child')

  await edit($, `${FEATURE}/a.ts`, 'agent-wf-grandchild')
  await read($, `${FEATURE}/a.ts`, 'agent-sub')
  // A stalled workflow agent retried under a new id: no spawn is raised, and the engine does not list it.
  await read($, `${MAIN}/a.ts`, 'agent-wf-retried')
  await edit($, `${MAIN}/a.ts`)
  w.effects.set(`cd ${MAIN} && ./gen.sh`, () => (w.repos.get(MAIN)!.unstaged['b.ts'] = 'x'))
  await bash($, w, `cd ${MAIN} && ./gen.sh`, 'agent-wf')

  const by = Object.fromEntries((await entries(w)).map(it => [it.path, { readers: it.readers, writers: it.writers }]))
  expect(by[MAIN]).toEqual({ readers: ['workflow'], writers: ['main', 'workflow'] })
  expect(by[FEATURE]).toEqual({ readers: ['subagent'], writers: ['workflow'] })
})

test('a loop never seen started is a subagent while no workflow ran, or when the engine lists it', async ($, on) => {
  const w = await started($, on)
  await read($, `${MAIN}/a.ts`, 'agent-before-reload')
  await spawn($, 'agent-wf', true)
  w.listed.push('agent-listed')
  await read($, `${FEATURE}/a.ts`, 'agent-listed')

  const by = Object.fromEntries((await entries(w)).map(it => [it.path, it.readers]))
  expect(by).toEqual({ [MAIN]: ['subagent'], [FEATURE]: ['subagent'], '/tmp': [] })
})

test("a workflow's agents outlive a reload of the mod", async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  on('state.get', { plugin: 'session-trail', key: 'workflowAgents' }, () => ({ value: { value: ['agent-wf'], version: 1 } }) as never)
  await $.session.start(START)

  await edit($, `${MAIN}/a.ts`, 'agent-wf')

  expect((await entries(w)).find(it => it.path === MAIN)?.writers).toEqual(['workflow'])
})

// ---------------------------------------------------------------------------
// Bash: a write is what changed

test('a command that only reads lists the places it ran in as read', async ($, on) => {
  const w = await started($, on)

  await bash($, w, `cd ${MAIN} && git status && grep -rn x src`)
  await bash($, w, `git -C ${FEATURE} log`)

  expect(await done(w)).toEqual({ [FEATURE]: 'r', [MAIN]: 'r', '/tmp': 'r' })
})

test('a command that changes a tracked file is a write whatever its text; one that changes none is a read whatever its text', async ($, on) => {
  const w = await started($, on)
  // A program the classifier holds as a reader, that rewrites a tracked file all the same.
  w.effects.set(`cd ${MAIN} && grep -rn x src`, () => (w.repos.get(MAIN)!.unstaged['src/a.ts'] = 'new'))
  await bash($, w, `cd ${MAIN} && grep -rn x src`)
  // A program the classifier holds as a writer, that changes nothing git tracks.
  await bash($, w, `cd ${FEATURE} && make && rm -rf dist`)

  expect(await done(w)).toEqual({ [FEATURE]: 'r', [MAIN]: 'w', '/tmp': 'r' })
})

test('a file already changed and changed again is a write; so is a staged change', async ($, on) => {
  const w = await started($, on)
  const main = w.repos.get(MAIN)!
  main.unstaged['a.ts'] = 'one'
  w.repos.get(FEATURE)!.staged['b.ts'] = 'h1'
  w.effects.set(`cd ${MAIN} && ./fmt`, () => (main.unstaged['a.ts'] = 'two'))
  w.effects.set(`cd ${FEATURE} && git add b.ts`, () => (w.repos.get(FEATURE)!.staged['b.ts'] = 'h2'))

  await bash($, w, `cd ${MAIN} && ./fmt`)
  await bash($, w, `cd ${FEATURE} && git add b.ts`)

  expect(await done(w)).toEqual({ [FEATURE]: 'w', [MAIN]: 'w', '/tmp': 'r' })
})

test('a commit, which moves HEAD and leaves the worktree clean, is a write', async ($, on) => {
  const w = await started($, on)
  const main = w.repos.get(MAIN)!
  main.staged['a.ts'] = 'h1'
  w.effects.set(`cd ${MAIN} && git commit -m x`, () => {
    main.head = 'c2'
    main.staged = {}
  })
  // Switching to a branch at the same commit moves HEAD too.
  w.effects.set(`git -C ${FEATURE} switch -c other`, () => (w.repos.get(FEATURE)!.branch = 'other'))

  await bash($, w, `cd ${MAIN} && git commit -m x`)
  await bash($, w, `git -C ${FEATURE} switch -c other`)

  expect(await done(w)).toEqual({ [FEATURE]: 'w', [MAIN]: 'w', '/tmp': 'r' })
})

test("a file another call of the session wrote while a command ran is that call's write, not the command's", async ($, on) => {
  const w = await started($, on)
  await spawn($, 'agent-sub', false)
  const main = w.repos.get(MAIN)!
  // A long test run, while a subagent edits a file of the same worktree.
  w.effects.set(`cd ${MAIN} && nr test`, async () => {
    main.unstaged['src/a.ts'] = 'edited'
    await edit($, `${MAIN}/src/a.ts`, 'agent-sub')
  })
  await bash($, w, `cd ${MAIN} && nr test`)
  expect((await entries(w)).find(it => it.path === MAIN)).toMatchObject({ readers: ['main'], writers: ['subagent'] })

  // A change of its own beside it still makes the command a write.
  w.effects.set(`cd ${MAIN} && nr gen`, async () => {
    main.unstaged['src/a.ts'] = 'edited again'
    main.unstaged['gen.ts'] = 'generated'
    await edit($, `${MAIN}/src/a.ts`, 'agent-sub')
  })
  await bash($, w, `cd ${MAIN} && nr gen`)
  expect((await entries(w)).find(it => it.path === MAIN)?.writers).toEqual(['main', 'subagent'])
})

test('a clone read for its code stays read: installed and built, it holds only untracked files', async ($, on) => {
  const w = await started($, on)
  const clone = `git clone https://example.test/lib.git ${LIB} && cd ${LIB} && npm install`
  // The clone makes a clean worktree; the install and the build only add untracked files.
  w.effects.set(clone, () => worktree(w, LIB))

  await bash($, w, clone)
  await bash($, w, `cd ${LIB} && npm run build && git fetch`)

  expect(await done(w)).toEqual({ [LIB]: 'r', '/tmp': 'r' })
})

test('a clone changed by the command that made it is written in', async ($, on) => {
  const w = await started($, on)
  const command = `git clone https://example.test/lib.git ${LIB} && cd ${LIB} && ./patch.sh`
  w.effects.set(command, () => (worktree(w, LIB).unstaged['src/a.ts'] = 'patched'))

  await bash($, w, command)

  expect(await done(w)).toEqual({ [LIB]: 'w', '/tmp': 'r' })
})

test('a command the engine holds read-only is a read, and runs no git status', async ($, on) => {
  const w = await started($, on)
  const command = `cd ${MAIN} && ls`
  w.readOnly.add(command)
  w.gitRuns.length = 0

  await bash($, w, command)

  expect(await done(w)).toEqual({ [MAIN]: 'r', '/tmp': 'r' })
  expect(w.gitRuns.filter(run => run.startsWith('status'))).toEqual([])
})

test('outside git, the classifier tells a write from the text', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/scratch')

  await bash($, w, 'cd /home/me/scratch && ls')
  expect(await done(w)).toEqual({ '/home/me/scratch': 'r', '/tmp': 'r' })
  await bash($, w, 'cd /home/me/scratch && touch a')
  expect(await done(w)).toEqual({ '/home/me/scratch': 'rw', '/tmp': 'r' })
})

test('a command that failed counts, one refused beneath does not', async ($, on) => {
  const w = await started($, on)
  w.fails.set(`cd ${MAIN} && rm -rf target`, 'deny')
  w.fails.set(`cd ${MAIN} && nr test`, 'error')
  w.effects.set(`cd ${MAIN} && nr test`, () => (w.repos.get(MAIN)!.unstaged['snap'] = 'x'))

  await bash($, w, `cd ${MAIN} && rm -rf target`)
  expect(await done(w)).toEqual({ '/tmp': '' })
  await bash($, w, `cd ${MAIN} && nr test`)
  expect(await done(w)).toEqual({ [MAIN]: 'w', '/tmp': 'r' })
})

// ---------------------------------------------------------------------------
// Where the session is

test('the entry holding the session directory is active, listed as soon as it moves there', async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  worktree(w, FEATURE)
  w.session.cwd = `${MAIN}/src`
  await $.session.start(START)
  expect(await entries(w)).toEqual([entry(MAIN, 1_000_000, { active: true })])

  await w.clock.advance(1_000)
  w.session.cwd = FEATURE
  await $.tool.run({ tool: 'EnterWorktree', path: FEATURE, tool_use_id: 'e-1' } as never)
  expect(await entries(w)).toEqual([entry(FEATURE, 1_001_000, { active: true }), entry(MAIN, 1_000_000)])

  // Back in a listed one, at the start of a turn: the flag moves, and the entry is dated.
  await w.clock.advance(1_000)
  w.session.cwd = MAIN
  await $.turn.start({ text: 'hi', turnId: 't-1' })
  expect(await entries(w)).toEqual([entry(MAIN, 1_002_000, { active: true, firstAt: 1_000_000 }), entry(FEATURE, 1_001_000)])

  // Outside git, the folder itself.
  w.session.cwd = '/tmp'
  await $.tool.run({ tool: 'ExitWorktree', action: 'keep', tool_use_id: 'x-1' } as never)
  expect((await entries(w)).map(it => [it.path, it.active])).toEqual([['/tmp', true], [MAIN, false], [FEATURE, false]])
})

test("a subagent's command in another worktree lists it without moving the active entry", async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  worktree(w, FEATURE)
  w.session.cwd = MAIN
  await $.session.start(START)
  await spawn($, 'agent-sub', false)

  await bash($, w, `cd ${FEATURE} && nr test`, 'agent-sub')

  expect(await entries(w)).toEqual([
    entry(FEATURE, 1_000_000, { readers: ['subagent'] }),
    entry(MAIN, 1_000_000, { readers: ['subagent'], active: true }),
  ])
})

// ---------------------------------------------------------------------------
// Temporary folders, and files written outside git

/** What the trail tells of each entry beyond who: the mark and the files, drives left out. */
const marks = async (w: World) =>
  Object.fromEntries((await entries(w)).map(it => [plain(it.path), [it.temporary === true, it.files?.map(plain)]]))

test('a write in the temporary folder marks its entry and keeps its file, whether a tool or a command names it', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/tmp/scratch')
  w.session.cwd = MAIN
  await edit($, '/tmp/scratch/a.md')
  // A command run in a worktree, that names a file elsewhere.
  w.effects.set('echo x > /tmp/scratch/b.csv', () => w.disk.add('/tmp/scratch/b.csv'))
  w.disk.add('/tmp/scratch/a.md')
  await bash($, w, 'echo x > /tmp/scratch/b.csv')

  const by = await marks(w)
  expect(by['/tmp/scratch']).toEqual([true, ['/tmp/scratch/b.csv', '/tmp/scratch/a.md']])
  expect(by[MAIN]).toEqual([false, undefined])
  expect((await done(w))[MAIN]).toBe('r')
})

test('the folder TEMP names is temporary too, as Windows names it', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/AppData/Temp')
  w.disk.add('/home/me/AppData/Temp/a.log')
  await edit($, '/home/me/AppData/Temp/a.log')
  expect((await marks(w))['/home/me/AppData/Temp']).toEqual([true, ['/home/me/AppData/Temp/a.log']])
})

test('in the folder CLAUDE_CODE_TMPDIR names, only what Claude Code keeps there is temporary', async ($, on) => {
  const w = await started($, on)
  for (const path of ['/data/claude-1000', '/data/claude-1000/a.log', '/data/claude', '/data/claude/b.log', '/data/notes', '/data/notes/plan.md', '/data/claude-notes', '/data/claude-notes/c.md']) w.disk.add(path)
  await edit($, '/data/claude-1000/a.log')
  await edit($, '/data/claude/b.log')
  await edit($, '/data/notes/plan.md')
  await edit($, '/data/claude-notes/c.md')
  const by = await marks(w)
  expect(Object.fromEntries(Object.entries(by).map(([path, [temporary]]) => [path, temporary]))).toMatchObject({
    '/data/claude-1000': true,
    '/data/claude': true,
    '/data/notes': false,
    '/data/claude-notes': false,
  })
})

test('a file a command names outside git counts only when the command created or changed it', async ($, on) => {
  const w = await started($, on)
  w.session.cwd = MAIN
  for (const path of ['/etc', '/etc/kept.conf', '/etc/changed.conf']) w.disk.add(path)
  await bash($, w, '[ -f /etc/kept.conf ] || cp a /etc/kept.conf')
  expect((await marks(w))['/etc']).toBeUndefined()

  w.effects.set('cp a /etc/kept.conf /etc/changed.conf; echo x > /etc/changed.conf', () => w.mtimes.set('/etc/changed.conf', 5))
  await bash($, w, 'cp a /etc/kept.conf /etc/changed.conf; echo x > /etc/changed.conf')
  expect((await marks(w))['/etc']).toEqual([false, ['/etc/changed.conf']])
})

test('a worktree git names by where the temporary folder really is counts as temporary', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/AppData/Temp')
  w.links.set('/home/me/AppData/Temp', '/data/temp')
  worktree(w, '/data/temp/clone')
  await edit($, '/data/temp/clone/a.ts')
  expect((await marks(w))['/data/temp/clone']).toEqual([true, undefined])
})

test('Git Bash reads /tmp as the temporary folder of Windows', () => {
  expect(fromTemp('/tmp/a/b.csv', 'C:/Users/me/Temp')).toBe('C:/Users/me/Temp/a/b.csv')
  expect(fromTemp('/tmp', 'C:/Users/me/Temp')).toBe('C:/Users/me/Temp')
  expect(fromTemp('/tmpx/a', 'C:/Users/me/Temp')).toBe('/tmpx/a')
  expect(fromTemp('/tmp/a', undefined)).toBe('/tmp/a')
})

test('a worktree keeps no file, and is only marked when it is temporary', async ($, on) => {
  const w = await started($, on)
  worktree(w, '/tmp/clone')
  await edit($, `${MAIN}/a.ts`)
  await edit($, '/tmp/clone/a.ts')

  const by = await marks(w)
  expect(by[MAIN]).toEqual([false, undefined])
  expect(by['/tmp/clone']).toEqual([true, undefined])
})

test('a folder outside git keeps the files written there, until they are gone or it is closed', { plugins: [caller] }, async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/notes')
  w.disk.add('/home/me/notes/a.md')
  w.disk.add('/home/me/notes/b.md')
  await edit($, '/home/me/notes/a.md')
  await edit($, '/home/me/notes/b.md')
  await read($, '/home/me/notes/c.md')
  expect((await marks(w))['/home/me/notes']).toEqual([false, ['/home/me/notes/b.md', '/home/me/notes/a.md']])

  w.disk.delete('/home/me/notes/b.md')
  await $.turn.complete({ turnId: 't-1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  expect((await marks(w))['/home/me/notes']).toEqual([false, ['/home/me/notes/a.md']])

  const path = (await entries(w)).find(it => plain(it.path) === '/home/me/notes')!.path
  await close($, path)
  expect((await marks(w))['/home/me/notes']).toEqual([false, undefined])
})

// ---------------------------------------------------------------------------
// The cap

test('past 500 entries, the least recent leaves first, never the active one', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  w.session.cwd = MAIN
  await $.session.start(START)
  const folders = Array.from({ length: MAX_ENTRIES }, (_, i) => `/data/f${i}`)
  for (const folder of folders) w.disk.add(folder)

  for (const folder of folders) {
    await w.clock.advance(1)
    await read($, `${folder}/a.txt`)
  }

  const list = await entries(w)
  expect(list).toHaveLength(MAX_ENTRIES)
  expect(list.at(-1)?.path).toBe(MAIN)
  expect(list.at(-1)?.active).toBe(true)
  expect(list.map(it => it.path)).not.toContain('/data/f0')
  expect(list[0]?.path).toBe(`/data/f${MAX_ENTRIES - 1}`)
})

// ---------------------------------------------------------------------------
// Folders gone

test("an entry whose folder is gone leaves at a main thread's turn, and the trail is saved", async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/notes')
  await read($, '/home/me/notes/a.md')
  await edit($, `${FEATURE}/a.ts`)
  await read($, `${MAIN}/a.ts`)
  await w.clock.advance(10_000)
  w.saves.length = 0

  // A worktree removed, a folder deleted; a subagent's turn checks nothing.
  w.disk.delete(FEATURE)
  w.disk.delete('/home/me/notes')
  await $.turn.start({ text: '', turnId: 't-sub', agentId: 'agent-sub' } as never)
  expect(Object.keys(await done(w))).toEqual([MAIN, FEATURE, '/home/me/notes', '/tmp'])

  await $.turn.complete({ turnId: 't-1', answer: '', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  expect(await done(w)).toEqual({ [MAIN]: 'r', '/tmp': '' })
  await w.clock.advance(10_000)
  expect(w.saved()?.['session-1']?.entries.map(it => it.path)).toEqual([MAIN, '/tmp'])
})

test('/session-trail leaves out what is gone; the active entry stays while the session directory is there', async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  worktree(w, FEATURE)
  w.session.cwd = MAIN
  await $.session.start(START)
  await read($, `${FEATURE}/a.ts`)
  expect(await show($)).toContain(FEATURE)

  w.disk.delete(FEATURE)
  expect(await show($)).not.toContain(FEATURE)
  expect(await show($)).toContain(MAIN)
})

// ---------------------------------------------------------------------------
// Close

test('a closed entry reads as only read until the session writes there again', { plugins: [caller] }, async ($, on) => {
  const w = await started($, on)
  await spawn($, 'agent-sub', false)
  await edit($, `${FEATURE}/a.ts`, 'agent-sub')
  await read($, `${FEATURE}/b.ts`)

  expect(await close($, FEATURE)).toBe(true)
  expect((await entries(w)).find(it => it.path === FEATURE)).toMatchObject({ readers: ['main', 'subagent'], writers: [] })

  await read($, `${FEATURE}/b.ts`)
  expect((await entries(w)).find(it => it.path === FEATURE)?.writers).toEqual([])
  await edit($, `${FEATURE}/a.ts`)
  expect((await entries(w)).find(it => it.path === FEATURE)?.writers).toEqual(['main'])

  expect(await close($, `${FEATURE}/src`)).toBe(false)
})

// ---------------------------------------------------------------------------
// Per conversation

test('a /clear starts another trail, and a resume brings the saved one back', async ($, on) => {
  const w = await started($, on)
  await edit($, `${MAIN}/a.ts`)

  await swap($, w, 'session-2')
  expect(w.saves).toEqual(['trails'])
  expect(Object.keys(w.saved() ?? {})).toEqual(['session-1'])
  expect(await w.trail()).toEqual({ session: 'session-2', entries: [{ ...entry('/tmp', 1_000_000, { repo: null, active: true }), temporary: true }] })
  await read($, `${FEATURE}/a.ts`)

  // Back to the first one: as it was saved, and where the session is now.
  await swap($, w, 'session-1')
  const back = await w.trail()
  expect(back?.session).toBe('session-1')
  expect(Object.fromEntries((back?.entries ?? []).map(it => [it.path, it.writers]))).toEqual({ '/tmp': [], [MAIN]: ['main'] })
})

test('a reloaded mod takes the trail back from its state', async ($, on) => {
  const w = world(on)
  worktree(w, MAIN)
  const before = entry(FEATURE, 900_000, { writers: ['main'] })
  on('state.get', { plugin: 'session-trail', key: 'trail' }, () => ({ value: { value: { session: 'session-1', entries: [before] }, version: 1 } }) as never)
  await $.session.start(START)

  await edit($, `${MAIN}/a.ts`)

  expect((await entries(w)).map(it => it.path)).toEqual([MAIN, '/tmp', FEATURE])
})

test('a trail is saved a while after it changes, once for many changes', async ($, on) => {
  const w = await started($, on)
  await edit($, `${MAIN}/a.ts`)
  await read($, `${FEATURE}/a.ts`)
  await w.clock.advance(9_000)
  expect(w.saves).toEqual([])

  await w.clock.advance(1_000)
  expect(w.saves).toEqual(['trails'])
  expect(w.saved()?.['session-1']?.entries.map(it => it.path)).toEqual([FEATURE, MAIN, '/tmp'])
})

test('a failed save is told once, and the trail is saved at the next change once the store takes it', async ($, on) => {
  const w = await started($, on)
  w.store.isFull = true
  await edit($, `${MAIN}/a.ts`)
  await w.clock.advance(10_000)
  await edit($, `${FEATURE}/a.ts`)
  await w.clock.advance(10_000)
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toContain('cannot save')

  w.store.isFull = false
  await read($, `${MAIN}/b.ts`)
  await w.clock.advance(10_000)
  expect(w.saved()?.['session-1']?.entries.map(it => it.path)).toEqual([MAIN, FEATURE, '/tmp'])
})

test('the trails saved more than 30 days ago are dropped at the start', async ($, on) => {
  const now = 1_000_000_000_000
  const old = { entries: [entry(MAIN, 0)], at: now - 31 * 24 * 3600 * 1000 }
  const recent = { entries: [entry(FEATURE, 0)], at: now - 29 * 24 * 3600 * 1000 }
  const w = world(on, { trails: { old, recent }, 'trail:session-0': old })
  await w.clock.set(now)
  await $.session.start(START)
  await w.clock.settle()

  expect(w.saved()).toEqual({ recent })
  expect(w.saves).toContain('-trail:session-0')
})

// ---------------------------------------------------------------------------
// The command

test('/session-trail prints the trail, most recent first', async ($, on) => {
  const w = await started($, on)
  w.disk.add('/home/me/notes')
  await read($, '/home/me/notes/a.md')
  await w.clock.advance(5 * 60_000)
  await edit($, `${MAIN}/a.ts`)
  await w.clock.advance(60_000)

  expect(await show($)).toBe(
    [
      'Where the session went, most recent first (3):',
      `- ${MAIN} · written by main · last 1 min ago, first 1 min ago`,
      '- /home/me/notes (outside git) · read by main · last 6 min ago, first 6 min ago',
      '- /tmp (outside git, here) · last 6 min ago, first 6 min ago',
    ].join('\n'),
  )
})
