/**
 * Pure logic behind /revert: what to delete, how to rewrite the session file,
 * and how to put it back if the session switch is refused. No pi runtime
 * imports (types only), so it can be unit-tested on its own.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface RevertPlan {
	/** Entry that becomes the leaf; null when the cut removes the first entry. */
	leafId: string | null;
	/** Entries to delete, bookkeeping included (model/thinking changes, labels, usage…). */
	deleteIds: Set<string>;
	/** How many of those are content you can see (messages, tool results, compactions, summaries). */
	deleteCount: number;
	/** How many of the visible ones are not on the active branch. */
	otherBranchCount: number;
	/** Later tool results of the same turn that are kept with the picked entry. */
	keptResults: number;
	/** The cut moves you onto a branch you are not on now. */
	switchesBranch: boolean;
	/** A user message was picked: its text goes back into the editor. */
	editorText?: string;
	/** Set when the cut can't be done safely; explains why. */
	blocked?: string;
}

type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Msg = { role: string; content?: unknown; toolCallId?: string; toolName?: string };

/** Entries that show up as rows in /tree and count as "something happened". */
function isContent(entry: SessionEntry): boolean {
	if (entry.type === "message") return msg(entry)?.role !== "system";
	return entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary";
}

/** The message of a message entry, loosened to the few fields this file reads. */
function msg(entry: SessionEntry): Msg | undefined {
	return entry.type === "message" ? (entry.message as Msg) : undefined;
}

function blocks(content: unknown): Block[] {
	return Array.isArray(content) ? (content as Block[]) : [];
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return blocks(content)
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("\n");
}

function toolCalls(entry: SessionEntry): Block[] {
	const m = msg(entry);
	return m?.role === "assistant" ? blocks(m.content).filter((b) => b.type === "toolCall") : [];
}

function oneLine(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** First string argument of a tool call, as a hint of what it did. */
function callHint(call: Block): string {
	const first = Object.values(call.arguments ?? {}).find((v) => typeof v === "string");
	return `${call.name ?? "tool"}${first ? ` ${first}` : ""}`;
}

/**
 * Work out what a cut at `pickedId` deletes. Any entry in the tree can be
 * picked, on the active branch or not. `activeBranch` is the current path,
 * root first; it is only used to describe the effect.
 *
 *   - user message / custom message: cut before it (it goes too), and its text
 *     goes back to the editor. Same as /tree.
 *   - anything else: it stays. For an assistant reply or a tool result the cut
 *     moves to the end of that turn's tool results, so no tool call is left
 *     without its result.
 *
 * Returns undefined when the entry doesn't exist.
 */
export function planRevert(entries: SessionEntry[], activeBranch: SessionEntry[], pickedId: string): RevertPlan | undefined {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const picked = byId.get(pickedId);
	if (!picked) return undefined;

	const children = new Map<string, SessionEntry[]>();
	for (const e of entries) {
		if (e.parentId) children.set(e.parentId, [...(children.get(e.parentId) ?? []), e]);
	}
	const active = new Set(activeBranch.map((e) => e.id));

	// `kept` is the stretch of entries from the picked one down to the new leaf;
	// `roots` are the subtrees to delete.
	let leafId: string | null;
	let kept: SessionEntry[] = [];
	let roots: string[];
	let editorText: string | undefined;

	const pickedMsg = msg(picked);
	if (pickedMsg?.role === "user" || picked.type === "custom_message") {
		leafId = picked.parentId;
		roots = [picked.id];
		editorText = textOf(pickedMsg ? pickedMsg.content : (picked as { content?: unknown }).content);
	} else {
		kept = [picked, ...restOfTurn(picked, byId, children, active)];
		leafId = kept[kept.length - 1].id;
		const keptIds = new Set(kept.map((e) => e.id));
		roots = kept.flatMap((k) => (children.get(k.id) ?? []).filter((c) => !keptIds.has(c.id)).map((c) => c.id));
	}

	const keptIds = new Set(kept.map((e) => e.id));
	const deleteIds = new Set<string>();
	const stack = [...roots];
	while (stack.length) {
		const id = stack.pop()!;
		if (deleteIds.has(id) || keptIds.has(id)) continue;
		deleteIds.add(id);
		for (const child of children.get(id) ?? []) stack.push(child.id);
	}

	let blocked: string | undefined;
	if (leafId === null && entries.some((e) => !deleteIds.has(e.id))) {
		// pi reads the last line of the file as the leaf; there is no way to say "no leaf" while other entries remain.
		blocked = "Can't cut before the first entry while other root-level entries exist.";
	}

	const visible = [...deleteIds].filter((id) => isContent(byId.get(id)!));
	return {
		leafId,
		deleteIds,
		deleteCount: visible.length,
		otherBranchCount: visible.filter((id) => !active.has(id)).length,
		keptResults: Math.max(0, kept.length - 1),
		switchesBranch: leafId !== null && !active.has(leafId),
		editorText: editorText?.trim() ? editorText : undefined,
		blocked,
	};
}

/**
 * Tool results of the picked entry's turn that come after it. If `picked` is
 * an assistant reply that made tool calls, or one of their results, the
 * remaining results are kept with it.
 */
function restOfTurn(
	picked: SessionEntry,
	byId: Map<string, SessionEntry>,
	children: Map<string, SessionEntry[]>,
	active: Set<string>,
): SessionEntry[] {
	// Walk up through tool results to the assistant reply that made the calls.
	const path: SessionEntry[] = [];
	let owner: SessionEntry | undefined = picked;
	while (owner && msg(owner)?.role === "toolResult") {
		path.push(owner);
		owner = owner.parentId ? byId.get(owner.parentId) : undefined;
	}
	if (!owner || msg(owner)?.role !== "assistant") return [];

	const pending = new Set(toolCalls(owner).map((c) => c.id));
	for (const e of path) pending.delete(msg(e)?.toolCallId);

	const tail: SessionEntry[] = [];
	let current = picked;
	while (pending.size > 0) {
		const next = (children.get(current.id) ?? []).filter((c) => {
			const m = msg(c);
			return m?.role === "toolResult" && m.toolCallId !== undefined && pending.has(m.toolCallId);
		});
		const follow = next.find((c) => active.has(c.id)) ?? next[0];
		if (!follow) break;
		pending.delete(msg(follow)?.toolCallId);
		tail.push(follow);
		current = follow;
	}
	return tail;
}

/**
 * Drop the planned entries from raw session JSONL. pi takes the last line of
 * the file as the leaf, so the new leaf is moved to the end (a no-op unless
 * another branch was written after it).
 */
export function cutSessionFile(raw: string, plan: Pick<RevertPlan, "leafId" | "deleteIds">): string {
	const out: string[] = [];
	let leafLine: string | undefined;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let entry: { type?: string; id?: string } = {};
		try {
			entry = JSON.parse(line);
		} catch {
			// Not ours to judge; keep it as it was.
		}
		const isEntry = entry.type !== "session" && entry.id !== undefined;
		if (isEntry && plan.deleteIds.has(entry.id!)) continue;
		if (isEntry && entry.id === plan.leafId) {
			leafLine = line;
			continue;
		}
		out.push(line);
	}
	if (leafLine) out.push(leafLine);
	return `${out.join("\n")}\n`;
}

function writeAtomic(file: string, data: string): void {
	const tmp = `${file}.revert-tmp`;
	writeFileSync(tmp, data);
	renameSync(tmp, file);
}

/**
 * Rewrite `file` with the cut applied, then run `switchSession` so pi reloads
 * it. The live session still holds the deleted entries in memory until the
 * switch succeeds, so if it is refused (another extension cancels it) or
 * fails, the original file is put back. Otherwise the next message would be
 * appended under a parent that is no longer in the file.
 */
export async function cutAndSwitch(
	file: string,
	plan: Pick<RevertPlan, "leafId" | "deleteIds">,
	switchSession: () => Promise<{ cancelled: boolean }>,
): Promise<"done" | "cancelled"> {
	const original = readFileSync(file, "utf8");
	writeAtomic(file, cutSessionFile(original, plan));
	try {
		if (!(await switchSession()).cancelled) return "done";
	} catch (error) {
		writeAtomic(file, original);
		throw error;
	}
	writeAtomic(file, original);
	return "cancelled";
}

/** One-line description of an entry, for the confirm dialog and the plain list. */
export function describeEntry(entry: SessionEntry, byId: Map<string, SessionEntry>, max = 90): string {
	const m = msg(entry);
	if (m?.role === "user") return oneLine(`user: ${textOf(m.content)}`, max);
	if (m?.role === "assistant") {
		const text = textOf(m.content);
		const calls = toolCalls(entry).map((c) => `→ ${callHint(c)}`);
		return oneLine(`assistant: ${[text, ...calls].filter((s) => s.trim()).join(" ")}`, max);
	}
	if (m?.role === "toolResult") {
		let parent = entry.parentId ? byId.get(entry.parentId) : undefined;
		while (parent && msg(parent)?.role === "toolResult") parent = parent.parentId ? byId.get(parent.parentId) : undefined;
		const call = parent ? toolCalls(parent).find((c) => c.id === m.toolCallId) : undefined;
		return oneLine(`tool result: ${call ? callHint(call) : (m.toolName ?? "tool")}`, max);
	}
	if (entry.type === "custom_message") return oneLine(`${entry.customType}: ${textOf(entry.content)}`, max);
	return entry.type;
}

/** Text for the confirm dialog. */
export function describePlan(plan: RevertPlan, picked: string): string {
	const n = plan.deleteCount;
	const noun = n === 1 ? "entry" : "entries";
	const lines = [plan.editorText !== undefined ? `Delete ${n} ${noun}, starting at:` : `Delete ${n} ${noun} after:`, picked];
	if (plan.otherBranchCount) lines.push(`${plan.otherBranchCount} of them on other branches.`);
	if (plan.keptResults) lines.push(`${plan.keptResults} more tool result${plan.keptResults === 1 ? "" : "s"} from the same turn stay with it.`);
	if (plan.editorText !== undefined) lines.push("The message goes back to the editor.");
	if (plan.switchesBranch) lines.push("This is another branch: you switch to it, and your current branch stays in the file.");
	lines.push("This cannot be undone.");
	return lines.join("\n");
}

/**
 * Flat list for UIs that can't show the tree (RPC): the active branch, oldest
 * first, user messages and assistant replies with text.
 */
export function listRows(entries: SessionEntry[], branch: SessionEntry[]): { id: string; label: string }[] {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const rows: { id: string; label: string }[] = [];
	for (const entry of branch) {
		const m = msg(entry);
		if (m?.role !== "user" && !(m?.role === "assistant" && textOf(m.content).trim())) continue;
		rows.push({ id: entry.id, label: `${rows.length + 1}. ${describeEntry(entry, byId, 110)}` });
	}
	return rows;
}
