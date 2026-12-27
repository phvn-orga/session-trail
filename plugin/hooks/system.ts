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
 * Whether a path, as `normalize` gives it, is in the system's temporary
 * folder: the one the environment names, and `/tmp` on Linux. Windows compares
 * without case, and a folder named without a drive holds on any.
 */
export async function isTemporary($: $, path: string): Promise<boolean> {
  const windows = onWindows($)
  const named = await Promise.all([
    $.env.get('TMPDIR').catch(() => undefined),
    $.env.get('TEMP').catch(() => undefined),
    $.env.get('TMP').catch(() => undefined),
  ])
  const { normalize } = paths($)
  const fold = (it: string) => (windows ? it.toLowerCase() : it)
  return [...named, windows ? undefined : '/tmp'].some(dir => {
    if (dir === undefined || dir === '') return false
    const root = fold(normalize(dir)).replace(/\/+$/, '')
    const given = /^[a-z]:/.test(root) ? fold(path) : fold(path).replace(/^[a-z]:/, '')
    return root !== '' && (given === root || given.startsWith(`${root}/`))
  })
}
