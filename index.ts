/**
 * pi-better-branches
 *
 * /revert: hard-cut the session at an entry you pick. Everything after it is
 * deleted from the session file. No branch, no summary.
 *
 * In the terminal UI the picker is pi's own /tree component, so you get the
 * same view: connectors, active-path marker, search, folding, filters. Other
 * UIs (RPC) get a plain list of the active branch.
 *
 * pi's /tree never deletes anything (it only moves the leaf), and the
 * extension API has no way to remove entries, so /revert rewrites the JSONL
 * and then reopens it with ctx.switchSession(sameFile). See revert.ts for
 * what gets cut and how a refused switch is rolled back.
 */

import { type ExtensionAPI, type ExtensionCommandContext, TreeSelectorComponent } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { cutAndSwitch, describeEntry, describePlan, listRows, planRevert } from "./revert";

/** /tree's selector with its title swapped, so it's clear Enter deletes. */
class RevertTreeSelector extends TreeSelectorComponent {
	revertTitle = "Revert";

	render(width: number): string[] {
		const lines = [...super.render(width)];
		// The title sits in the first few lines; never touch the tree rows below.
		for (let i = 0; i < Math.min(lines.length, 5); i++) {
			if (!lines[i].includes("Session Tree")) continue;
			lines[i] = truncateToWidth(lines[i].replace("Session Tree", this.revertTitle), width, "");
			break;
		}
		return lines;
	}
}

function pickFromTree(ctx: ExtensionCommandContext): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const selector = new RevertTreeSelector(
			ctx.sessionManager.getTree(),
			ctx.sessionManager.getLeafId(),
			tui.terminal.rows,
			(entryId) => done(entryId),
			() => done(undefined),
		);
		selector.revertTitle = theme.fg("warning", "Revert: Enter deletes everything after the selected entry");
		return selector;
	});
}

async function pickFromList(ctx: ExtensionCommandContext): Promise<string | undefined> {
	const rows = listRows(ctx.sessionManager.getEntries(), ctx.sessionManager.getBranch());
	if (rows.length === 0) {
		ctx.ui.notify("No messages to revert to.", "warning");
		return undefined;
	}
	const choice = await ctx.ui.select("Revert to… (everything after it is deleted)", rows.map((r) => r.label));
	return rows.find((r) => r.label === choice)?.id;
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("revert", {
		description: "Delete everything after a chosen entry (no branch, no summary)",
		handler: async (_args, ctx) => {
			await ctx.waitForIdle();

			const file = ctx.sessionManager.getSessionFile();
			if (!file || !existsSync(file)) {
				ctx.ui.notify("Nothing saved to revert yet. Send a message first.", "warning");
				return;
			}

			const pickedId = ctx.mode === "tui" ? await pickFromTree(ctx) : await pickFromList(ctx);
			if (!pickedId) return;

			const entries = ctx.sessionManager.getEntries();
			const plan = planRevert(entries, ctx.sessionManager.getBranch(), pickedId);
			if (!plan) {
				ctx.ui.notify("That entry no longer exists.", "warning");
				return;
			}
			if (plan.blocked) {
				ctx.ui.notify(plan.blocked, "warning");
				return;
			}
			if (plan.deleteCount === 0) {
				ctx.ui.notify("Nothing after that point to revert.", "info");
				return;
			}

			const byId = new Map(entries.map((e) => [e.id, e]));
			const picked = describeEntry(byId.get(pickedId)!, byId);
			if (!(await ctx.ui.confirm("Revert session?", describePlan(plan, picked)))) return;

			// pi shows "Resumed session" right after the switch; notify from the new session after that.
			let notify: ((message: string) => void) | undefined;
			const outcome = await cutAndSwitch(file, plan, () =>
				ctx.switchSession(file, {
					withSession: async (next) => {
						// Runs inside pi's switch, after the new session is live. A throw here would make
						// cutAndSwitch restore the old file under it, so nothing in here may throw.
						try {
							notify = (message) => next.ui.notify(message, "info");
							if (plan.editorText !== undefined) next.ui.setEditorText(plan.editorText);
						} catch {
							// Cosmetic only.
						}
					},
				}),
			);
			if (outcome === "done") {
				const n = plan.deleteCount;
				try {
					notify?.(`Reverted: deleted ${n} ${n === 1 ? "entry" : "entries"}`);
				} catch {
					// Cosmetic only.
				}
			}
			if (outcome === "cancelled") ctx.ui.notify("Another extension cancelled the session switch. Nothing was changed.", "warning");
		},
	});
}
