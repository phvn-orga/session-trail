// What git says of a directory: the worktree holding it, and that worktree's
// tracked state, which the Bash hook compares before and after a command.
//
// Git is run directly rather than through `$.vcs`: `vcs.status` answers only
// for the trusted workspace's repository, where a session also reads and
// writes in clones and other repositories, and `vcs.diff` counts lines, which
// a second change to a modified line keeps. Every call passes
// `--no-optional-locks`, so that reading never takes the index's lock from a
// command running beside it.

import type { EngineInterface } from 'claude-code'
import { type Place, type Snapshot, parseStatus } from './rules'
import { isTemporary, paths } from './system'

type $ = EngineInterface

const GIT_TIMEOUT_MS = 5_000

/**
 * The worktree each directory was found in. A directory outside git is asked
 * again each time: a clone or a `git init` there makes it a worktree.
 */
const worktrees = new Map<string, Place>()

/** A git command's output in `cwd`, `stdin` written to it; null when it fails, times out or cannot start. */
async function git($: $, cwd: string, args: string[], stdin?: string): Promise<string | null> {
  const answer = await $.process
    .run(['git', '--no-optional-locks', ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, ...(stdin === undefined ? {} : { stdin }) })
    .catch(() => undefined)
  return answer === undefined || answer.exitCode !== 0 ? null : answer.stdout
}

/** The git worktree holding `dir`, absolute, with its common git directory; null outside one, or once its root is gone. */
export async function worktreeOf($: $, dir: string): Promise<Place | null> {
  const known = worktrees.get(dir)
  if (known !== undefined) {
    if (await $.fs.exists(known.path).catch(() => true)) return known
    worktrees.delete(dir)
    return null
  }
  const out = await git($, dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
  const [root, repo] = out?.trim().split('\n') ?? []
  // A git before 2.31 echoes `--path-format=absolute`, which it does not know.
  const { isAbsolute, normalize } = paths($)
  if (root === undefined || repo === undefined || !isAbsolute(root) || !isAbsolute(repo)) return null
  const place = { path: normalize(root), repo: normalize(repo) }
  worktrees.set(dir, place)
  return place
}

/** The place `dir` belongs to: its git worktree, else the folder itself; null when it does not exist. */
export async function placeOf($: $, dir: string): Promise<Place | null> {
  const worktree = await worktreeOf($, dir)
  const place = worktree ?? ((await $.fs.exists(dir).catch(() => false)) ? { path: dir, repo: null } : null)
  if (place === null) return null
  return (await isTemporary($, place.path)) ? { ...place, temporary: true } : place
}

/**
 * The tracked state of the worktree at `root`; null when git does not answer.
 * The contents on disk are hashed only for the files changed since the
 * index: one `git status` when there are none.
 */
export async function snapshot($: $, root: string): Promise<Snapshot | null> {
  const out = await git($, root, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-uno', '-z'])
  if (out === null) return null
  const { head, files } = parseStatus(out)
  const read = files.filter(file => file.read).map(file => file.path)
  // A path is a line of `--stdin-paths`: one holding a line break cannot be hashed.
  if (read.some(path => path.includes('\n'))) return null
  const hashed = read.length === 0 ? '' : await git($, root, ['hash-object', '--no-filters', '--stdin-paths'], `${read.join('\n')}\n`)
  if (hashed === null) return null
  const hashes = new Map(read.map((path, i) => [path, hashed.split('\n')[i] ?? '']))
  return { head, files: Object.fromEntries(files.map(file => [file.path, `${file.line}\0${hashes.get(file.path) ?? ''}`])) }
}
