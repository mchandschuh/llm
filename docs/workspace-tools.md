# Workspace file tools

The file and command tools that are confined to one directory.

## Workspace file tools

`createWorkspaceTools({ root, maxReadBytes?, allowCommands?, maxOutputBytes? })`
returns `{ tools, invoker }`: five tool definitions and a `ToolInvoker` that
performs them inside one directory, the workspace root. Pass both to a chat session or to `complete`:

```js
import { chatFactory, createWorkspaceTools } from '@mchandschuh/llm';

const { tools, invoker } = createWorkspaceTools({ root: '/path/to/workspace' });

const session = chatFactory.createSession({
  request: {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: 'Fix the typo in notes.txt.',
    systemPrompt: 'Use the tools to read and change files.',
    toolOptions: { tools, autoInvoke: true, maxRounds: 8, maxCalls: 16 },
  },
  toolInvoker: invoker,
});

const turn = await session.sendUserMessage('Go.');
console.log(turn.response.status, turn.response.toolResults);
```

| Tool | Arguments | Result |
| --- | --- | --- |
| `read_file` | `path` | `{ content, truncated }` |
| `write_file` | `path`, `content` | `{ bytes }`, the size written |
| `list_directory` | `path` (`.` is the workspace root) | `{ entries: [{ name, type }] }` |
| `edit_file` | `path`, `oldText`, `newText` | `{ bytes }`, the new size of the file |
| `run_command` | `argv`, optional `timeoutMs` | `{ exitCode, stdout, stderr, timedOut, truncated }` |

- `root` must be an existing directory. A relative `root` is resolved against
  the working directory when the tools are created.
- `read_file` returns UTF-8 text of at most `maxReadBytes` bytes (a positive
  integer, 65536 when omitted) and sets `truncated` when `content` is not the
  whole file. A character that the cap would cut is left out. Bytes that are not
  UTF-8 are returned as U+FFFD, still within the cap.
- `write_file` creates or replaces a file. It does not create directories.
- `list_directory` sorts the entries by name. `type` is `file`, `directory` or
  `other`; a symbolic link is `other`.
- `edit_file` replaces exactly one occurrence of `oldText` with `newText` and
  keeps every other byte. When `oldText` is empty, does not occur, or occurs
  more than once (overlapping occurrences count), the call fails and the file is
  not changed.
- `run_command` runs `argv[0]` with the other elements as its arguments, passed
  literally: there is no shell, so nothing is expanded or split. It starts in
  the workspace root, with no input on stdin. `allowCommands` lists the
  executables that may run, and it is empty when omitted, so by default nothing
  runs. `argv[0]` must be exactly equal to an entry (a bare name such as `git`
  is found through `PATH`); a path to the same executable, a name that only
  contains an entry, and anything else is a tool error and nothing is started.
  An `argv` that is missing, empty or not an array of strings, a `timeoutMs`
  that is not an integer from 1 to 2147483647, and an executable that cannot be
  started are tool errors too.
- A command still running after `timeoutMs` milliseconds (60000 when omitted)
  is killed with SIGKILL together with the processes it started that stayed in
  its process group; the call returns at once with `timedOut: true` and
  `exitCode: null`, without waiting for a process that left the group and still
  holds the output. `stdout` and `stderr` hold at most the first
  `maxOutputBytes` bytes each (a positive integer, 65536 when omitted), a
  character the cap would cut is left out, and `truncated` is true when either
  stream was longer. The cap does not stop the command: it is read to its end
  and `exitCode` is its own. A non-zero exit is a result, not a tool error.
- `run_command` limits what runs and where it starts, and nothing more: only the
  working directory is the workspace root. An allowed command can reach any file
  or network the calling process can, and inherits its environment, so allow
  only executables that are safe to run with that authority.

Every `path` is resolved relative to the workspace root; an absolute path is
accepted when it is inside the root. A path that leaves the root is rejected and
nothing is performed: through `..`, as an absolute path elsewhere, or through a
symbolic link that resolves outside. A link whose target is missing or cannot be
resolved is rejected too; a link that resolves inside the root is followed. `..`
is applied to the path text before any link is looked up. The checks are made
when a call runs; they do not protect against another process that changes the
workspace at the same time, or against a hard link to a file outside it.

A tool error is a rejected `invoke` whose message names the tool and, for a file
tool, the path.
With `autoInvoke`, the model receives it as an error tool result. One invoker
runs its calls one at a time, in the order they are made, so parallel calls on
the same file do not overwrite each other. A running command therefore delays
the calls after it on the same invoker until it ends or times out.
