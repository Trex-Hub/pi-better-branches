import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cutAndSwitch, cutSessionFile, describeEntry, describePlan, listRows, planRevert } from "./revert";

let n = 0;
const text = (t: string) => [{ type: "text", text: t }];
function entry(type: string, parentId: string | null, extra: object = {}, id = `e${++n}`): SessionEntry {
	return { type, id, parentId, timestamp: "2026-01-01T00:00:00.000Z", ...extra } as SessionEntry;
}
const user = (parentId: string | null, t: string, id?: string) =>
	entry("message", parentId, { message: { role: "user", content: text(t) } }, id);
const assistant = (parentId: string, content: object[], id?: string) =>
	entry("message", parentId, { message: { role: "assistant", content } }, id);
const result = (parentId: string, toolCallId: string, id?: string) =>
	entry("message", parentId, { message: { role: "toolResult", toolCallId, toolName: "bash", content: text("ok") } }, id);
const call = (id: string, command = "ls") => ({ type: "toolCall", id, name: "bash", arguments: { command } });

const path = (entries: SessionEntry[], leaf: string) => {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const out: SessionEntry[] = [];
	for (let e = byId.get(leaf); e; e = e.parentId ? byId.get(e.parentId) : undefined) out.unshift(e);
	return out;
};
const ids = (s: Set<string>) => [...s].sort();

describe("planRevert", () => {
	// sys -> u1 -> a1(calls c1,c2) -> r1 -> r2 -> a2 -> u2 -> a3
	const sys = entry("model_change", null, {}, "sys");
	const u1 = user("sys", "first", "u1");
	const a1 = assistant("u1", [{ type: "text", text: "looking" }, call("c1"), call("c2")], "a1");
	const r1 = result("a1", "c1", "r1");
	const r2 = result("r1", "c2", "r2");
	const a2 = assistant("r2", text("done"), "a2");
	const u2 = user("a2", "second", "u2");
	const a3 = assistant("u2", text("reply"), "a3");
	const all = [sys, u1, a1, r1, r2, a2, u2, a3];
	const active = path(all, "a3");

	test("assistant reply: it stays, everything after it goes", () => {
		const plan = planRevert(all, active, "a2")!;
		expect(ids(plan.deleteIds)).toEqual(["a3", "u2"]);
		expect(plan.leafId).toBe("a2");
		expect(plan.editorText).toBeUndefined();
		expect(plan.switchesBranch).toBe(false);
	});

	test("tool-calling reply keeps all its results", () => {
		const plan = planRevert(all, active, "a1")!;
		expect(plan.leafId).toBe("r2");
		expect(plan.keptResults).toBe(2);
		expect(ids(plan.deleteIds)).toEqual(["a2", "a3", "u2"]);
	});

	test("a tool result mid-turn snaps to the end of that turn's results", () => {
		const plan = planRevert(all, active, "r1")!;
		expect(plan.leafId).toBe("r2");
		expect(plan.keptResults).toBe(1);
		expect(ids(plan.deleteIds)).toEqual(["a2", "a3", "u2"]);
	});

	test("the last tool result of a turn needs no snapping", () => {
		const plan = planRevert(all, active, "r2")!;
		expect(plan.leafId).toBe("r2");
		expect(plan.keptResults).toBe(0);
	});

	test("user message: cut before it, text returns to the editor", () => {
		const plan = planRevert(all, active, "u2")!;
		expect(plan.leafId).toBe("a2");
		expect(plan.editorText).toBe("second");
		expect(ids(plan.deleteIds)).toEqual(["a3", "u2"]);
	});

	test("custom message behaves like a user message", () => {
		const cm = entry("custom_message", "a3", { customType: "note", content: "remember this", display: true }, "cm");
		const tail = assistant("cm", text("ok"), "a4");
		const entries = [...all, cm, tail];
		const plan = planRevert(entries, path(entries, "a4"), "cm")!;
		expect(plan.leafId).toBe("a3");
		expect(plan.editorText).toBe("remember this");
		expect(ids(plan.deleteIds)).toEqual(["a4", "cm"]);
	});

	test("bookkeeping entries are plain cut points: kept, descendants deleted", () => {
		const plan = planRevert(all, active, "sys")!;
		expect(plan.leafId).toBe("sys");
		expect(plan.deleteCount).toBe(7);
	});

	test("the current leaf has nothing after it", () => {
		expect(planRevert(all, active, "a3")!.deleteCount).toBe(0);
	});

	test("trailing bookkeeping is removed but isn't counted, and alone it isn't worth a revert", () => {
		const tail = entry("thinking_level_change", "a3", { thinkingLevel: "high" }, "tl");
		const entries = [...all, tail];
		const atLeaf = planRevert(entries, path(entries, "tl"), "a3")!;
		expect(ids(atLeaf.deleteIds)).toEqual(["tl"]);
		expect(atLeaf.deleteCount).toBe(0);
		const earlier = planRevert(entries, path(entries, "tl"), "a2")!;
		expect(ids(earlier.deleteIds)).toEqual(["a3", "tl", "u2"]);
		expect(earlier.deleteCount).toBe(2);
	});

	test("hidden system messages and usage records aren't counted", () => {
		const sysMsg = entry("message", "a3", { message: { role: "system", content: "" } }, "sm");
		const usage = entry("usage", "sm", {}, "us");
		const entries = [...all, sysMsg, usage];
		const plan = planRevert(entries, path(entries, "us"), "a2")!;
		expect(plan.deleteIds.size).toBe(4);
		expect(plan.deleteCount).toBe(2);
	});

	test("unknown entry", () => {
		expect(planRevert(all, active, "nope")).toBeUndefined();
	});

	test("branches below the cut are deleted, branches above it are kept", () => {
		const below = user("a1", "alt under a1", "below"); // child of the picked a1, off the kept result chain
		const above = user("sys", "alt above u1", "above"); // sibling of u1, above the cut
		const entries = [...all, below, above];
		const plan = planRevert(entries, path(entries, "a3"), "a1")!;
		expect(plan.deleteIds.has("below")).toBe(true);
		expect(plan.deleteIds.has("above")).toBe(false);
		expect(plan.otherBranchCount).toBe(1);
	});

	describe("picking on another branch", () => {
		// main: ... a2 -> u2 -> a3 (active).  side: a2 -> s1 -> s2 -> s3
		const s1 = user("a2", "side question", "s1");
		const s2 = assistant("s1", text("side reply"), "s2");
		const s3 = user("s2", "side follow-up", "s3");
		const entries = [...all, s1, s2, s3];
		const act = path(entries, "a3");

		test("cuts that branch and switches to it, leaving the active branch alone", () => {
			const plan = planRevert(entries, act, "s2")!;
			expect(plan.leafId).toBe("s2");
			expect(ids(plan.deleteIds)).toEqual(["s3"]);
			expect(plan.switchesBranch).toBe(true);
			expect(plan.otherBranchCount).toBe(1);
		});

		test("a user message there returns to the entry before it", () => {
			const plan = planRevert(entries, act, "s3")!;
			expect(plan.leafId).toBe("s2");
			expect(plan.editorText).toBe("side follow-up");
			expect(plan.switchesBranch).toBe(true);
		});

		test("cutting the shared stem takes both branches", () => {
			const plan = planRevert(entries, act, "a2")!;
			expect(ids(plan.deleteIds)).toEqual(["a3", "s1", "s2", "s3", "u2"]);
			expect(plan.otherBranchCount).toBe(3);
			expect(plan.switchesBranch).toBe(false);
		});
	});

	describe("first entry", () => {
		test("a root-level first message empties the session", () => {
			const a = user(null, "hello", "a");
			const b = assistant("a", text("hi"), "b");
			const plan = planRevert([a, b], [a, b], "a")!;
			expect(plan.leafId).toBeNull();
			expect(plan.deleteIds.size).toBe(2);
			expect(plan.blocked).toBeUndefined();
		});

		test("is refused while another root-level entry would remain", () => {
			const a = user(null, "hello", "a");
			const other = user(null, "other root", "o");
			const plan = planRevert([a, other], [a], "a")!;
			expect(plan.blocked).toBeDefined();
		});
	});
});

describe("describe helpers", () => {
	const u = user(null, "hello   there\nfriend", "u");
	const a = assistant("u", [{ type: "text", text: "checking" }, call("c1", "ls -la")], "a");
	const r = result("a", "c1", "r");
	const byId = new Map([u, a, r].map((e) => [e.id, e]));

	test("describeEntry", () => {
		expect(describeEntry(u, byId)).toBe("user: hello there friend");
		expect(describeEntry(a, byId)).toBe("assistant: checking → bash ls -la");
		expect(describeEntry(r, byId)).toBe("tool result: bash ls -la");
		expect(describeEntry(u, byId, 10)).toHaveLength(10);
	});

	test("describePlan mentions what matters", () => {
		const text = describePlan(
			{ leafId: "x", deleteIds: new Set(["a", "b", "c", "bookkeeping"]), deleteCount: 3, otherBranchCount: 2, keptResults: 1, switchesBranch: true, editorText: "hi" },
			"user: hello",
		);
		expect(text).toContain("Delete 3 entries, starting at:");
		expect(text).toContain("2 of them on other branches");
		expect(text).toContain("1 more tool result from the same turn");
		expect(text).toContain("goes back to the editor");
		expect(text).toContain("another branch");
		expect(text).toContain("cannot be undone");
	});

	test("listRows is oldest first and skips tool-only turns", () => {
		const toolOnly = assistant("r", [call("c2")], "t");
		const reply = assistant("t", text("all done"), "d");
		const entries = [u, a, r, toolOnly, reply];
		const rows = listRows(entries, entries);
		expect(rows.map((x) => x.id)).toEqual(["u", "a", "d"]);
		expect(rows[0].label.startsWith("1. ")).toBe(true);
		expect(rows[2].label.startsWith("3. ")).toBe(true);
	});
});

describe("cutSessionFile", () => {
	const header = JSON.stringify({ type: "session", id: "9f1c-uuid", version: 3 });
	const line = (e: SessionEntry) => JSON.stringify(e);

	test("drops planned entries and keeps the rest verbatim", () => {
		const a = user(null, "a", "a");
		const b = assistant("a", text("b"), "b");
		const c = user("b", "c", "c");
		const raw = [header, line(a), line(b), line(c)].join("\n") + "\n";
		expect(cutSessionFile(raw, { leafId: "b", deleteIds: new Set(["c"]) })).toBe([header, line(a), line(b)].join("\n") + "\n");
	});

	test("moves the new leaf to the end when another branch was written later", () => {
		const a = user(null, "a", "a");
		const b = assistant("a", text("b"), "b");
		const c = user("b", "c", "c");
		const d = assistant("a", text("other branch"), "d");
		const raw = [header, line(a), line(b), line(c), line(d)].join("\n") + "\n";
		const out = cutSessionFile(raw, { leafId: "b", deleteIds: new Set(["c"]) });
		expect(out.trim().split("\n").map((l) => JSON.parse(l).id)).toEqual(["9f1c-uuid", "a", "d", "b"]);
	});

	test("never matches the header by id", () => {
		const raw = `${header}\n${line(user(null, "a", "a"))}\n`;
		expect(cutSessionFile(raw, { leafId: null, deleteIds: new Set(["9f1c-uuid"]) }).split("\n")[0]).toBe(header);
	});
});

describe("cutAndSwitch", () => {
	const seed = () => {
		const a = user(null, "a", "a");
		const b = assistant("a", text("b"), "b");
		const c = user("b", "c", "c");
		const raw = [JSON.stringify({ type: "session", id: "s", version: 3 }), ...[a, b, c].map((e) => JSON.stringify(e))].join("\n") + "\n";
		const file = join(mkdtempSync(join(tmpdir(), "revert-test-")), "s.jsonl");
		writeFileSync(file, raw);
		return { file, raw, plan: { leafId: "b", deleteIds: new Set(["c"]) } };
	};

	test("keeps the cut when the switch succeeds", async () => {
		const { file, raw, plan } = seed();
		let seen = "";
		expect(await cutAndSwitch(file, plan, async () => ((seen = readFileSync(file, "utf8")), { cancelled: false }))).toBe("done");
		expect(seen).not.toContain('"id":"c"'); // the switch reads the cut file
		expect(readFileSync(file, "utf8")).toBe(seen);
		expect(readFileSync(file, "utf8")).not.toBe(raw);
	});

	test("restores the original when the switch is cancelled", async () => {
		const { file, raw, plan } = seed();
		expect(await cutAndSwitch(file, plan, async () => ({ cancelled: true }))).toBe("cancelled");
		expect(readFileSync(file, "utf8")).toBe(raw);
	});

	test("restores the original and rethrows when the switch fails", async () => {
		const { file, raw, plan } = seed();
		await expect(cutAndSwitch(file, plan, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
		expect(readFileSync(file, "utf8")).toBe(raw);
	});
});
