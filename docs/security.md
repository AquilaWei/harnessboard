# Security

Harnessboard runs **one Security agent for all tasks**. Its job is to keep this computer safe
while agents work. Every permission request a worker makes passes through these steps, in
order. The first one that settles it wins:

1. **Built-in rules (the floor)**: clearly dangerous requests are denied at once, and the
   reason goes back to the agent. No model is asked and nobody can remove these rules:
   - deleting the system or your home directory
   - writing to or formatting a disk device
   - fork bombs
   - shutting down or rebooting the machine
   - writing to system directories, `~/.ssh` or `~/.claude`
   - recursive deletes outside the task's folder
   - recursive permission changes of the system or your home directory
   - writing to Harnessboard's own data: the Security list, the database (`harness.db`) and
     the settings (`config.json`). Shell commands that only read them (`cat`, `grep`, …)
     pass.
2. **Rules that already allow it**: the task's and the global tool rules, an exact approval
   from earlier in the task, or a routine read, build or test inside the task's folders.
3. **The Security list**: command prefixes Security learned, such as `cargo test` (allow) or
   `git push --force` (deny). A deny entry matches any part of a chained command. An allow
   entry only matches a plain command, without shell operators, whose paths stay inside the
   task's folders.
4. **The Security model**: everything else. It sees the task's goal and acceptance criteria,
   the folders and the request, and answers one of:
   - **allow**: the worker goes on. The task keeps an exact approval, so the same operation
     does not ask again.
   - **deny**: the reason goes back to the worker.
   - **ask_user**: you decide on the board, with Security's reason shown.

When Security can not answer (turned off, its provider is out of quota, its turn failed or
gave no decision), the request comes to you.

## Who can change the list

**Only Security.** It adds and removes entries with its own tools. The board and the API
show the list read-only (Settings → Security, `GET /api/security`). Every other agent may
read the file but not write it: that is one of the built-in rules. The built-in rules are not
in the list and can not be removed.

## Settings

Settings → Security chooses the agent profile, model and reasoning effort. Only profiles that
run on this computer (not in a Docker sandbox) are offered. **Off** sends every request the
fixed rules do not settle to you. The default is the `claude` profile with the CLI's own model.

```json
{ "security": { "agentId": "claude", "model": null, "effort": null } }
```

## One conversation, with handoffs

Security handles requests one batch at a time; requests that arrive together share one model
call. Its conversation continues from batch to batch. It is replaced, with a **handoff
note** the outgoing Security writes for the next one, when:

- you change its profile, model or effort, or
- its context passes 60% of the model's window.

Handoff notes are kept as files.

## Where it is stored

Everything is under `security/` in the data folder:

| File                | What it holds                                                             |
| ------------------- | ------------------------------------------------------------------------- |
| `list.json`         | The learned entries.                                                      |
| `decisions.jsonl`   | Every decision, with its source; the board shows the last ones.           |
| `state.json`        | The current conversation, the model calls, their tokens and the handoffs. |
| `handoff-<time>.md` | The handoff notes.                                                        |

Each task's history also records Security's decisions on its requests.

Settings → Security shows how many model calls Security made and how many tokens they used.
