# session-trail

A Claude Code mod that records where a session read and wrote: the git worktrees and folders it went through, who did it, and when.

Several sessions often work in the same repository, each in its own worktree. session-trail answers "where did this session actually change something?" so that other mods, or you, can tell a worktree that was only read from one that holds the session's changes.

## What it records

One entry per git worktree, or per folder outside git. Each entry holds:

- the kinds of loop that read there and that wrote there: the main thread, a subagent, or an agent a workflow started;
- when the session first came there and when it last did;
- whether the session's directory is there now (true for at most one entry);
- whether it is under the system's temporary folder, or Claude Code's own in `CLAUDE_CODE_TMPDIR`;
- outside git, the files written there: those a tool wrote, and those a command named and created or changed, at most 100.

Entries are listed most recent first, at most 500. Past that, the one least recently worked in leaves, never the active one. An entry whose folder no longer exists (a worktree removed, a folder deleted) leaves the trail at the next turn, and before `/session-trail` prints; the active one stays while the session's directory exists.

### What counts as a write

A write is what changed, not what the command says.

- **Bash in a git worktree:** git's view of the worktree (`HEAD`, tracked files' status and content) is taken before and after the call. Any difference is a write. A commit, a checkout or a reset is a write. A clone that is then installed or built stays a read, since untracked files do not count.
- **Bash outside git:** a classifier of the command's text decides. A file it names is listed only when its date or size changed during the call.
- **Edit, Write, NotebookEdit:** writes. A file one of them wrote while a Bash call ran is left out of that call's comparison.
- **Read, LSP, Grep, Glob, and commands the engine holds read-only:** reads. No git state is taken for a read-only command.

## Install

```sh
claude plugin marketplace add phvn-orga/session-trail
claude plugin install session-trail@session-trail
```

Linux and Windows. Nothing is drawn in the terminal and the mod has no option to set.

## Usage

`/session-trail` prints the trail: each worktree or folder, who read and wrote there, and when. It takes no argument. Typed from a phone through Remote Control it runs, but its text reply is not shown there.

The trail belongs to the conversation. A `/clear` starts another one, and a resume brings the saved one back. Trails are saved in the store, shared by every session, and purged after 30 days, within a size budget (the oldest conversations go first).

## For other mods

The trail is published in the mod's state, `session-trail` / `trail`, typed in [`plugin/types/index.d.ts`](plugin/types/index.d.ts):

```ts
const { value } = await $.state.get({ plugin: 'session-trail', key: 'trail' })
// value: { session: string, entries: TrailEntry[] }
```

The noun `$.sessionTrail` carries one call:

```ts
// Sets the entry back to read-only until the session writes there again.
// Answers whether the trail holds an entry at that path.
await $.sessionTrail.close({ path: entry.path })
```

Only this mod writes its state. Follow changes with an `on('state.set', { plugin: 'session-trail', key: 'trail' }, ...)` hook, no dependency needed.

## Known limits

> [!NOTE]
> A write is read from git's view of a worktree around a Bash call, so some changes cannot be attributed.

- Changes a background Bash call makes later, after the call returned, are not seen.
- The PowerShell tool is not tracked.
- A command that writes outside the folders it runs in is seen only for a file it names outside git: where a command runs is where it starts and where a `cd` or `git -C` takes it.
- A change made outside the session during a long Bash call (an editor, another session) is counted as that call's write, and so is a change by another Bash call of the session: git cannot tell who made it.
- A branch switch counts as a write, since it moves `HEAD`.

## Development

```sh
claude plugin validate plugin
claude plugin test plugin
```

CI runs both on Linux and Windows.
