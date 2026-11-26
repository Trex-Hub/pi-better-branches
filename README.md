# pi-better-branches

`/revert` for [pi](https://github.com/earendil-works/pi): hard-cut the session at any entry you pick. Everything after it is deleted from the session file. No branch, no summary.

pi's `/tree` never deletes anything, it only moves the leaf, and the extension API can't remove entries. `/revert` rewrites the session JSONL and reopens it with `ctx.switchSession(sameFile)`.

## Usage

```
/revert
```

1. In the terminal UI this opens pi's own `/tree` view (connectors, active-path `•`, search, folding, filters, your `treeFilterMode`) under a "Revert" title. Pick any entry: user message, assistant reply, tool call result, even an entry on another branch. Other UIs (RPC) get a plain list of the active branch.
2. Confirm. The prompt says how many entries will be deleted.

| You pick | Result |
|---|---|
| A user message | It and everything after it is deleted. Its text goes back into the editor, like `/tree`. |
| An assistant reply or a tool result | It stays; everything after it is deleted. If it belongs to a turn with several tool calls, the cut moves to the end of that turn's results, so no call is left without its result. |
| Any other entry (compaction, summary…) | It stays; everything after it is deleted. |
| An entry on another branch | Same rules, and you switch to that branch. Your previous branch stays in the file. |

"After" means every descendant of the entry, including other branches hanging off it. Branches off earlier entries are untouched. The delete is permanent.

The count in the prompt only includes entries you can see as rows; bookkeeping (model/thinking changes, labels, usage) after the cut is removed silently.

## Safety

The file is rewritten before pi reloads the session. If another extension cancels the switch (`session_before_switch`) or it fails, the original file is put back and nothing changes.

Refused: cutting before the first entry while other root-level entries exist (pi reads the last line of the file as the leaf and can't represent "no leaf" next to other entries).

## Install

```bash
pi install git:github.com/Trex-Hub/pi-better-branches
```

Or add `"git:github.com/Trex-Hub/pi-better-branches"` to `packages` in `~/.pi/agent/settings.json` and run `/reload`. Pin a tag or commit with `@<ref>`. Requires pi 1.6.0 or newer.

## Notes

- The tree picker is pi's `TreeSelectorComponent`, an internal export of `@earendil-works/pi-coding-agent`. Tested on pi 1.6.0; a pi release that changes it may need a tweak here. The title swap relies on its heading text "Session Tree"; if that changes, the picker still works and the confirm prompt still says what will be deleted.
- `switchSession` rebuilds extensions with `session_start` reason `"resume"`.

## Development

```bash
bun test          # revert.ts: planning, file cut, rollback
bun run typecheck
```

`revert.ts` is pure logic (no pi runtime imports); `index.ts` is the command and the picker.
