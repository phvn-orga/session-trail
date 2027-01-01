// What this mod gives other mods: the trail in its state, and `$.sessionTrail`.

/** The kind of loop a tool call ran in: the main thread, a subagent, or an agent a workflow started. */
export type TrailAgent = 'main' | 'subagent' | 'workflow'

/**
 * A place the session went: a git worktree, or a folder outside git.
 *
 * A read is a Read (or LSP, Grep, Glob) of a file or folder there, or a Bash
 * command run there that changed nothing git tracks. A write is an Edit,
 * Write or NotebookEdit of a file there, or a Bash command run there after
 * which git reads `HEAD` or a tracked file otherwise than before: untracked
 * files (a build's output, an install) do not count, and a fresh clone counts
 * as read. Outside git, a classifier of the command's text tells a write.
 * Where a command runs is where it starts and where a `cd` or `git -C` takes
 * it; a write it makes by naming a path elsewhere is not seen.
 */
export type TrailEntry = {
  /** The worktree's root, or the folder; absolute, with `/` (`C:/x` on Windows). */
  path: string
  /** The worktree's common git directory, the same for every worktree of a repository; null for a folder outside git. */
  repo: string | null
  /** The kinds of loop that read there, in the order of `TrailAgent`. */
  readers: TrailAgent[]
  /**
   * The kinds of loop that wrote there since the session started or since the
   * entry was last closed (`SessionTrail.close`); empty when the session only
   * read there.
   */
  writers: TrailAgent[]
  /** When the session first came there, milliseconds since the epoch. */
  firstAt: number
  /** When it last read, wrote or came there: the order of the entries. */
  lastAt: number
  /**
   * Whether the session's directory is there now: the worktree holding it, or
   * the folder itself outside git. True for at most one entry, which is listed
   * as soon as the directory moves there, read in or not.
   */
  active: boolean
  /** The entry is under the system's temporary folder, or Claude Code's own; absent otherwise. */
  temporary?: true
  /**
   * Outside git only: the files written there since the session started or the
   * entry was last closed, the last written first, at most `MAX_FILES`; absolute,
   * as `path`. Those a tool took, or a command named: a command that writes
   * without naming its files leaves none. Absent without any.
   */
  files?: string[]
}

/** The trail of one conversation. */
export type Trail = {
  /** The conversation, as `$.session.id()` names it: a `/clear` or a resume starts another trail. */
  session: string
  /**
   * Most recent first, at most 500: past that, the one least recently worked
   * in leaves, never the active one. An entry whose folder is gone leaves at
   * the main thread's next turn start or end, and before `/session-trail`
   * prints; the active one stays while the session's directory exists.
   */
  entries: TrailEntry[]
}

export type SessionTrail = {
  /**
   * Sets the entry at `path` back to read-only until the session writes there
   * again: its writers join its readers. Answers whether the trail holds an
   * entry at that path (as `TrailEntry.path` spells it), once the trail
   * published holds the change.
   *
   * The answer waits for this mod's write of the trail in progress: a
   * `state.set` hook on that value calls it without awaiting it.
   *
   * @example
   * await $.sessionTrail.close({ path: entry.path })
   */
  close(request: { path: string }): Promise<boolean>
}

declare module 'claude-code' {
  interface EngineInterface {
    sessionTrail: SessionTrail
  }

  interface PluginState {
    'session-trail': {
      /** The current conversation's trail; absent until this mod's first start. */
      trail: Trail
      /** This mod's bookkeeping: the ids of the agents workflows started, which outlive a reload of it. */
      workflowAgents: string[]
    }
  }
}
