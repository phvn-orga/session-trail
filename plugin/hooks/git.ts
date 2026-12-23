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
import { type Place, type Snapshot, hasUnstaged, trackedStatus } from './rules'
import { paths } from './system'

type $ = EngineInterface

const GIT_TIMEOUT_MS = 5_000

/**
 * The worktree each directory was found in. A directory outside git is asked
 * again each time: a clone or a `git init` there makes it a worktree.
 */
const worktrees = new Map<string, Place>()

/** A git command's output in `cwd`; null when it fails, times out or cannot start. */
async function git($: $, cwd: string, args: string[]): Promise<string | null> {
  const answer = await $.process
    .run(['git', '--no-optional-locks', ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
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
  if (worktree !== null) return worktree
  return (await $.fs.exists(dir).catch(() => false)) ? { path: dir, repo: null } : null
}

/**
 * The tracked state of the worktree at `root`; null when git does not answer.
 * The unstaged changes are read only when there are some: one `git status`
 * otherwise. A binary file reads as changed whatever its contents, so a second
 * change to one already modified is not seen.
 */
export async function snapshot($: $, root: string): Promise<Snapshot | null> {
  const out = await git($, root, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-uno', '-z'])
  if (out === null) return null
  const status = trackedStatus(out)
  if (!hasUnstaged(status)) return { status, diff: null }
  const diff = await git($, root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color'])
  return diff === null ? null : { status, diff: await digest(diff) }
}

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
