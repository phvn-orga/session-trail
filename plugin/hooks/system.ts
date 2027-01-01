// What depends on the system the session runs on: how paths are written and
// compared, and the home directory `~` stands for. Paths are compared in the
// form git prints them, `/` between parts and `C:/` for a drive on Windows,
// whatever form the engine or a tool gave.

import type { EngineInterface } from 'claude-code'

type $ = EngineInterface

/** How paths are read and compared, none of it touching `$`. */
export type Paths = {
  /** Whether a path, as `normalize` gives it, is absolute. */
  isAbsolute: (path: string) => boolean
  /** A path in the form git prints and the trail compares paths in. */
  normalize: (path: string) => string
  /** The directory holding an absolute path, as `normalize` gives it. */
  parent: (path: string) => string
}

const LINUX: Paths = {
  isAbsolute: path => path.startsWith('/'),
  normalize: path => path,
  parent: path => path.slice(0, path.lastIndexOf('/')) || '/',
}

const WINDOWS: Paths = {
  // A path from the root of the current drive (`/x`) is absolute as well:
  // Windows, and the engine, take it on that drive.
  isAbsolute: path => /^[A-Za-z]:\//.test(path) || path.startsWith('/'),
  normalize: path => path.replaceAll('\\', '/').replace(/^[a-z]:/, drive => drive.toUpperCase()),
  parent: path => {
    const dir = path.slice(0, path.lastIndexOf('/'))
    // The root of a drive keeps its separator: `C:` alone is the drive's current directory.
    return dir === '' || /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir
  },
}

/** Whether the session runs on Windows, told by how the engine spells this mod's directory. */
function onWindows($: $): boolean {
  return !$.plugin.root.startsWith('/')
}

export function paths($: $): Paths {
  return onWindows($) ? WINDOWS : LINUX
}

/** The home directory the shell expands `~` to, as `normalize` gives it: Git Bash takes `HOME`, else the user's profile. */
export async function home($: $): Promise<string | undefined> {
  const [home, profile] = await Promise.all([
    $.env.get('HOME').catch(() => undefined),
    onWindows($) ? $.env.get('USERPROFILE').catch(() => undefined) : undefined,
  ])
  const found = home !== undefined && home !== '' ? home : profile
  return found === undefined || found === '' ? undefined : paths($).normalize(found)
}

/**
 * Whether a path, as `normalize` gives it, is in a temporary folder: the
 * system's, as the environment names it, `/tmp` on Linux, and the subfolder
 * Claude Code keeps in `CLAUDE_CODE_TMPDIR`, which may hold work beside it.
 * Windows compares without case, and a folder named without a drive holds on
 * any.
 */
export async function isTemporary($: $, path: string): Promise<boolean> {
  const windows = onWindows($)
  const named = await Promise.all([
    $.env.get('TMPDIR').catch(() => undefined),
    $.env.get('TEMP').catch(() => undefined),
    $.env.get('TMP').catch(() => undefined),
  ])
  const own = await $.env.get('CLAUDE_CODE_TMPDIR').catch(() => undefined)
  const { normalize } = paths($)
  const fold = (it: string) => (windows ? it.toLowerCase() : it)
  /** What follows `dir` in the path, undefined outside it. */
  const after = (dir: string) => {
    const root = fold(normalize(dir)).replace(/\/+$/, '')
    const given = /^[a-z]:/.test(root) ? fold(path) : fold(path).replace(/^[a-z]:/, '')
    return root !== '' && (given === root || given.startsWith(`${root}/`)) ? given.slice(root.length) : undefined
  }
  const holds = (dir: string) => after(dir) !== undefined
  const holdsOwn = (dir: string) => /^\/claude(-\d+)?(\/|$)/.test(after(dir) ?? '')
  const dirs = [...named, windows ? undefined : '/tmp'].filter(dir => dir !== undefined && dir !== '') as string[]
  if (dirs.some(holds) || (own && holdsOwn(own))) return true
  // git names a worktree by where it really is, the environment maybe by a link or a short name.
  const isReally = async (dir: string, test: (dir: string) => boolean) => {
    const real = await realPath($, dir)
    return real !== undefined && test(real)
  }
  return (await Promise.all([...dirs.map(dir => isReally(dir, holds)), ...(own ? [isReally(own, holdsOwn)] : [])])).some(Boolean)
}

/** Where each temporary folder really is: it does not move while the session runs. */
const realPaths = new Map<string, string>()

async function realPath($: $, dir: string): Promise<string | undefined> {
  const known = realPaths.get(dir)
  if (known !== undefined) return known
  const real = (await $.fs.stat(dir, { resolve: true }).catch(() => undefined))?.realPath
  if (real !== undefined) realPaths.set(dir, real)
  return real
}

/** The folder Git Bash mounts `/tmp` on, the user's temporary one; undefined on Linux, where `/tmp` is itself. */
export async function mountedTemp($: $): Promise<string | undefined> {
  if (!onWindows($)) return undefined
  // Windows looks at TMP first.
  const temp = (await $.env.get('TMP').catch(() => undefined)) || (await $.env.get('TEMP').catch(() => undefined))
  return temp ? paths($).normalize(temp).replace(/\/+$/, '') : undefined
}

/** A path as a command names it, with `/tmp` read as `temp`, what `mountedTemp` gave. */
export function fromTemp(path: string, temp: string | undefined): string {
  return temp === undefined ? path : path.replace(/^\/tmp(?=\/|$)/, () => temp)
}
