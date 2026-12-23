// A shell command line read as the shell reads it, without running it: its
// simple commands, the program each one runs, and the directories they run
// in. Pure functions: the Bash hook and `writes.ts` read commands through them.

/** A redirection: its operator as written (`>`, `>>`, `&>`, `<`, `>&`...) and its target. */
export type Redirect = { op: string; target: string }

/**
 * One simple command: its words, quotes removed; `depth` > 0 inside `$(...)`;
 * `group` the path of the `( ... )` subshells around it (`/1/2`), empty
 * outside; its redirections, heredocs apart.
 */
export type Simple = { words: string[]; depth: number; group: string; redirects: Redirect[] }

/**
 * The simple commands of a shell command line: split on `&&`, `||`, `;`,
 * `|`, `&`, newlines and parentheses, with quotes, escapes, redirections and
 * heredocs read as the shell reads them. Commands inside `$(...)` and
 * backquotes come too, before the command that holds them. Expansions are
 * left as written.
 */
export function simpleCommands(line: string): Simple[] {
  const parser = new Parser(line)
  parser.commands(0)
  return parser.out
}

class Parser {
  i = 0
  readonly out: Simple[] = []
  /** The subshells open, innermost last, and the count of those opened so far. */
  private groups: number[] = []
  private opened = 0
  constructor(private readonly s: string) {}

  /** Reads commands up to `close` (consumed) or the end. */
  commands(depth: number, close?: string): void {
    const s = this.s
    let words: string[] = []
    let redirects: Redirect[] = []
    let word: string | null = null
    // What the next word is: a redirection's target, or a heredoc's tag.
    let next: 'word' | 'target' | 'tag' | 'tag-' = 'word'
    let op = ''
    let heredocs: Array<{ tag: string; strip: boolean }> = []
    let groups = 0
    const endWord = () => {
      if (word === null) return
      if (next === 'word') words.push(word)
      else if (next === 'target') redirects.push({ op, target: word })
      else heredocs.push({ tag: word, strip: next === 'tag-' })
      word = null
      next = 'word'
    }
    const endCommand = () => {
      endWord()
      if (words.length > 0 || redirects.length > 0) {
        this.out.push({ words, depth, group: this.groups.map(id => `/${id}`).join(''), redirects })
      }
      words = []
      redirects = []
    }
    while (this.i < s.length) {
      const c = s[this.i] as string
      const after = s[this.i + 1]
      if (c === close && (close !== ')' || groups === 0)) {
        this.i++
        endCommand()
        return
      }
      if (c === '\n') {
        this.i++
        endCommand()
        this.heredocs(heredocs)
        heredocs = []
      } else if (c === ' ' || c === '\t') {
        this.i++
        endWord()
      } else if (c === '#' && word === null) {
        while (this.i < s.length && s[this.i] !== '\n') this.i++
      } else if (c === '\\') {
        if (after !== '\n' && after !== undefined) word = (word ?? '') + after
        this.i += 2
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1)
        const stop = end === -1 ? s.length : end
        word = (word ?? '') + s.slice(this.i + 1, stop)
        this.i = stop + 1
      } else if (c === '"') {
        this.i++
        word = (word ?? '') + this.quoted(depth)
      } else if (c === '$' && after === '(' && s[this.i + 2] === '(') {
        word = (word ?? '') + this.arithmetic()
      } else if (c === '$' && after === '(') {
        this.i += 2
        this.commands(depth + 1, ')')
        word = `${word ?? ''}$(...)`
      } else if (c === '`') {
        this.i++
        this.commands(depth + 1, '`')
        word = `${word ?? ''}\`...\``
      } else if (c === '(' && word !== null && /^[A-Za-z_]\w*\+?=$/.test(word)) {
        // An array assignment, `A=(a b)` or `A+=(c)`: its words are values, not commands.
        word += this.array(depth)
      } else if ((c === '<' || c === '>') && after === '(') {
        // A process substitution, `<(...)`: its commands run, the word stands for a file.
        this.i += 2
        this.commands(depth + 1, ')')
        word = `${word ?? ''}${c}(...)`
      } else if (c === '<' || c === '>' || (c === '&' && after === '>')) {
        // A file descriptor before the operator is part of it.
        if (word !== null && /^\d+$/.test(word)) word = null
        endWord()
        if (c === '<' && after === '<' && s[this.i + 2] !== '<') {
          this.i += 2
          next = s[this.i] === '-' ? 'tag-' : 'tag'
          if (next === 'tag-') this.i++
        } else {
          const start = this.i
          while (this.i < s.length && '<>&|'.includes(s[this.i] as string)) this.i++
          op = s.slice(start, this.i)
          next = 'target'
        }
      } else if (';|&()'.includes(c)) {
        this.i += after === c || (c === '|' && after === '&') ? 2 : 1
        // The command before a parenthesis is outside the subshell it opens or closes.
        endCommand()
        if (c === '(') {
          groups++
          this.groups.push(++this.opened)
        }
        if (c === ')' && groups > 0) {
          groups--
          this.groups.pop()
        }
      } else {
        word = (word ?? '') + c
        this.i++
      }
    }
    endCommand()
  }

  /** The rest of a double-quoted string, its commands read. */
  private quoted(depth: number): string {
    const s = this.s
    let out = ''
    while (this.i < s.length) {
      const c = s[this.i] as string
      const after = s[this.i + 1]
      if (c === '"') {
        this.i++
        return out
      }
      if (c === '\\' && after !== undefined && '"\\$`\n'.includes(after)) {
        if (after !== '\n') out += after
        this.i += 2
      } else if (c === '$' && after === '(' && s[this.i + 2] === '(') {
        out += this.arithmetic()
      } else if (c === '$' && after === '(') {
        this.i += 2
        this.commands(depth + 1, ')')
        out += '$(...)'
      } else if (c === '`') {
        this.i++
        this.commands(depth + 1, '`')
        out += '`...`'
      } else {
        out += c
        this.i++
      }
    }
    return out
  }

  /** An arithmetic expansion, `$((n-30))`, read whole: it runs no command. */
  private arithmetic(): string {
    const start = this.i
    let open = 0
    while (this.i < this.s.length) {
      const c = this.s[this.i] as string
      this.i++
      if (c === '(') open++
      else if (c === ')' && --open === 0) break
    }
    return this.s.slice(start, this.i)
  }

  /**
   * The parenthesised values of an array assignment, quotes kept as written;
   * the commands of a substitution in them are read as such.
   */
  private array(depth: number): string {
    const start = this.i
    this.i++
    while (this.i < this.s.length && this.s[this.i] !== ')') {
      const c = this.s[this.i] as string
      const after = this.s[this.i + 1]
      if (c === '$' && after === '(' && this.s[this.i + 2] === '(') this.arithmetic()
      else if (c === '$' && after === '(') {
        this.i += 2
        this.commands(depth + 1, ')')
      } else if (c === '`') {
        this.i++
        this.commands(depth + 1, '`')
      } else if (c === "'" || c === '"') {
        const end = this.s.indexOf(c, this.i + 1)
        this.i = end === -1 ? this.s.length : end + 1
      } else this.i += c === '\\' ? 2 : 1
    }
    this.i++
    return this.s.slice(start, this.i)
  }

  /** Skips the bodies of the heredocs opened on the line just ended. */
  private heredocs(open: Array<{ tag: string; strip: boolean }>): void {
    for (const { tag, strip } of open) {
      while (this.i < this.s.length) {
        const end = this.s.indexOf('\n', this.i)
        const stop = end === -1 ? this.s.length : end
        const text = this.s.slice(this.i, stop)
        this.i = stop + 1
        if ((strip ? text.replace(/^\t+/, '') : text) === tag) break
      }
    }
  }
}

/** Commands that run the command after them, and their options taking a value. */
const WRAPPERS: Record<string, string[]> = {
  command: [],
  exec: [],
  nohup: [],
  time: ['-f', '-o'],
  setsid: [],
  stdbuf: ['-i', '-o', '-e'],
  nice: ['-n'],
  sudo: ['-u', '-g', '-C', '-D', '-h', '-p', '-U'],
  env: ['-u', '-C', '-S'],
  timeout: ['-s', '-k'],
}

/** Shell keywords that open a command of a compound one (`then git push`). */
export const KEYWORDS = ['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']

/** The program and its arguments: keywords, environment assignments and wrappers left out. */
export function argv(words: string[]): string[] {
  let at = 0
  for (;;) {
    while (at < words.length && KEYWORDS.includes(words[at] as string)) at++
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[at] as string)) at++
    const program = basename(words[at] ?? '')
    const valued = WRAPPERS[program]
    if (valued === undefined) break
    at++
    while (at < words.length && (words[at] as string).startsWith('-')) {
      if (valued.includes(words[at] as string)) at++
      at++
    }
    // `timeout` takes a duration first.
    if (program === 'timeout') at++
  }
  return words.slice(at)
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/**
 * `path` from `base`, normalised; undefined when the shell would expand it or
 * `base` is not known. A `base` on a drive (`C:/x`, as on Windows) keeps it
 * for a relative `path`, and a `path` on a drive is then absolute as well,
 * written as Git Bash takes it (see `onDrive`).
 */
export function resolveDir(base: string | undefined, path: string | undefined): string | undefined {
  if (path === undefined || path === '' || path === '-' || path.startsWith('~') || /[$`*?]/.test(path)) {
    return undefined
  }
  if (!path.startsWith('/') && base === undefined) return undefined
  const drive = base?.match(DRIVE)?.[0]
  const given = drive === undefined ? path : onDrive(path)
  const own = drive === undefined ? undefined : given.match(DRIVE)?.[0]
  const from = own ?? (given.startsWith('/') ? '' : (drive ?? ''))
  const full =
    own !== undefined ? given.slice(own.length) : given.startsWith('/') ? given : `${base?.slice(from.length)}/${given}`
  const parts: string[] = []
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `${from}/${parts.join('/')}`
}

/** The drive a path starts on, before the `/` of its root. */
const DRIVE = /^[A-Za-z]:(?=\/)/

/**
 * `path` as Git Bash, the session's shell on Windows, takes it, in the form
 * the mod compares paths in (`C:/Users/u`): `\` separates as `/` does, a
 * drive is mounted at `/c`, and its letter is a capital.
 */
function onDrive(path: string): string {
  const slashed = path.replaceAll('\\', '/')
  const mounted = slashed.replace(/^\/([A-Za-z])(?=\/|$)/, (_, letter: string) => `${letter}:`)
  const rooted = /^[A-Za-z]:$/.test(mounted) ? `${mounted}/` : mounted
  return rooted.replace(/^[a-z]:/, drive => drive.toUpperCase())
}

/** The programs of a command line run in `cwd`, each with its arguments and the directory it runs in. */
function* programs(command: string, cwd: string | undefined) {
  // The directory each subshell moved to; a subshell starts in the one around it.
  const dirs = new Map<string, string | undefined>([['', cwd]])
  const dirOf = (group: string): string | undefined =>
    dirs.has(group) ? dirs.get(group) : dirOf(group.slice(0, group.lastIndexOf('/')))
  for (const { words, depth, group } of simpleCommands(command)) {
    const args = argv(words)
    const program = basename(args[0] ?? '')
    const dir = dirOf(group)
    if (program === 'cd' || program === 'pushd' || program === 'popd') {
      if (depth === 0) dirs.set(group, program === 'popd' ? undefined : resolveDir(dir, args[1]))
      continue
    }
    yield { program, args, dir }
  }
}

/**
 * The directories a command line run in `cwd` runs in, each once: `cwd`, and
 * where a `cd` or a `git -C` takes one of its programs. A directory not to be
 * followed is left out.
 */
export function commandDirs(command: string, cwd: string | undefined): string[] {
  const dirs = new Set<string>()
  if (cwd !== undefined) dirs.add(cwd)
  for (const { program, args, dir } of programs(command, cwd)) {
    const where = program === 'git' ? gitCommand(args.slice(1), dir).dir : dir
    if (where !== undefined) dirs.add(where)
  }
  return [...dirs]
}

export const GIT_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']

/** `git [options] <sub> <rest...>` run in `cwd`: its subcommand, what follows it, and the directory `-C` gives. */
export function gitCommand(
  args: string[],
  cwd: string | undefined,
): { sub: string | undefined; rest: string[]; dir: string | undefined } {
  let dir = cwd
  let at = 0
  while (at < args.length && (args[at] as string).startsWith('-')) {
    const option = args[at] as string
    if (option === '-C') dir = resolveDir(dir, args[at + 1])
    at += GIT_VALUED.includes(option) ? 2 : 1
  }
  return { sub: args[at], rest: args.slice(at + 1), dir }
}
