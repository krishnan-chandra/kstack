import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AutopilotResult } from "../pr-autopilot/types.ts";
import { GitHubError } from "../shared/github.ts";
import { buildNavigationComment, parseNavigationCommentEntries } from "../shared/stack/topology.ts";
import { JjError } from "./jj.ts";
import { landStack, landStackFromTool } from "./land.ts";
import { NativeStackError } from "./native-stack.ts";
import {
	advanceStack,
	inspectStack,
	planStack,
	publishStack,
	publishStackFromTool,
	syncStack,
} from "./orchestrator.ts";
import { renderInspect, renderPlan } from "./render.ts";
import {
	commit,
	fakeGithub,
	fakeJj,
	fakeNativeStack,
	landed,
	openPrs,
	permissiveLock,
	readyPr,
	ui,
} from "./test-fixtures.ts";
import type { BookmarkTarget, NavigationEntry, OpenPullRequest } from "./types.ts";

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function changeIdAt(index: number): string {
	return String.fromCharCode(97 + index).repeat(3);
}

function linearStack(size: number) {
	return Array.from({ length: size }, (_, index) =>
		commit(changeIdAt(index), `feat${index + 1}`, index === 0 ? "trunk" : `${changeIdAt(index - 1)}-commit`),
	);
}

function linearPrs(size: number): OpenPullRequest[] {
	return Array.from({ length: size }, (_, index) => ({
		number: 11 + index,
		headRef: `feat${index + 1}`,
		headCommitId: `${changeIdAt(index)}-commit`,
		baseRef: index === 0 ? "main" : `feat${index}`,
		title: `feat${index + 1}`,
		draft: true,
		url: `https://example/${11 + index}`,
		headOwner: "o",
	}));
}

function stackedJj(size: number) {
	const stack = linearStack(size);
	const bookmarks = stack.map((item) => ({ name: item.bookmarks[0], commitId: item.commitId }));
	return fakeJj({
		fetchStack: async () => stack,
		listLocalBookmarks: async () => bookmarks,
		listRemoteBookmarks: async () => bookmarks,
	});
}

function navEntry(prNumber: number, bookmark: string, status: NavigationEntry["status"] = "open"): NavigationEntry {
	return { prNumber, bookmark, base: "main", status };
}

function kstackComment(entries: readonly NavigationEntry[], id = 1) {
	return { id, body: buildNavigationComment(entries, "main"), user: "publisher" };
}

describe("jj publication transition traces", () => {
	for (const scenario of [
		"create",
		"create-ready",
		"create-qualified-base",
		"repair-qualified-base",
		"repair",
		"repair-rejected",
		"repair-indeterminate",
		"existing-draft",
		"existing-ready",
		"existing-ready-abort",
		"link-fails",
		"ready-fails",
		"create-indeterminate",
		"prefix-gap",
		"cancel-before",
		"cancel-after-push",
		"cancel-after-create",
	]) {
		it(scenario, async (t) => {
			const events: unknown[] = [];
			const controller = new AbortController();
			const hasExisting = scenario.startsWith("repair") || scenario.startsWith("existing");
			const github = fakeGithub();
			const native = fakeNativeStack();
			const result = await publishStack(
				{
					cwd: "/repo",
					top: "feat2",
					remote: "origin",
					ready: scenario !== "create" && !scenario.startsWith("repair"),
				},
				{
					run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
					ui: {
						...ui(),
						confirm: async () => {
							if (scenario === "cancel-before") controller.abort();
							return true;
						},
					},
					jj: fakeJj({
						pushBookmark: async (...args) => {
							events.push(["push", args.slice(0, 3)]);
							if (scenario === "cancel-after-push") controller.abort();
						},
					}),
					github: fakeGithub({
						getDefaultBranch: async () => (scenario.endsWith("qualified-base") ? "refs/heads/main" : "main"),
						listOpenPrs: async () => {
							if (hasExisting)
								return linearPrs(2).map((pr) => ({
									...pr,
									baseRef: scenario.startsWith("repair") && pr.number === 11 ? "old" : pr.baseRef,
									draft: !scenario.startsWith("existing-ready"),
								}));
							if (scenario === "prefix-gap") return [linearPrs(2)[1]];
							return [];
						},
						createDraftPr: async (input) => {
							const { signal: _signal, ...args } = input;
							events.push(["create", args]);
							if (scenario === "create-indeterminate" || scenario === "prefix-gap")
								throw new GitHubError("create uncertain", "indeterminate");
							if (scenario === "cancel-after-create") controller.abort();
							return github.createDraftPr(input);
						},
						updatePrBase: async ({ signal: _signal, ...input }) => {
							events.push(["repair", input]);
							if (scenario === "repair-rejected") throw new GitHubError("repair rejected");
							if (scenario === "repair-indeterminate") throw new GitHubError("repair uncertain", "indeterminate");
						},
						markPrReady: async (...args) => {
							events.push(["ready", args.slice(0, 3)]);
							if (scenario === "ready-fails") throw new GitHubError("ready rejected");
						},
						getAuthenticatedUser: async () => undefined,
					}),
					nativeStack: fakeNativeStack({
						link: async (input) => {
							const { signal: _signal, ...args } = input;
							events.push(["link", args]);
							if (scenario === "link-fails") throw new NativeStackError("link rejected", "failed");
							if (scenario === "existing-ready-abort") controller.abort();
							return native.link(input);
						},
					}),
					generatePrMetadata: async ({ bookmark }) => ({ title: `Title ${bookmark}`, body: `Body ${bookmark}` }),
					loadRepositoryPrTemplate: () => undefined,
					acquirePublicationLock: permissiveLock(),
					signal: controller.signal,
				},
			);
			assert.notEqual(result.status, "blocked");
			t.assert.snapshot({ events, result });
		});
	}
});

describe("inspect and plan", () => {
	it("inspects an injected stack that is independent of this repository's trunk", async () => {
		const model = await inspectStack(
			{ cwd: "/repo", top: "feat2" },
			{ run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }), ui: ui(), jj: fakeJj() },
		);
		assert.equal(model.trunk.commitId, "trunk");
		assert.equal(model.top, "feat2");
		assert.equal(model.stack.length, 2);
		assert.equal(model.blockers.length, 0);
	});

	it("reports one canonical change count when an empty working-copy change trails the top bookmark", async () => {
		const bottom = { ...commit("aaa", "unused"), bookmarks: [] };
		const top = commit("bbb", "feat2", "aaa-commit");
		const workingCopy = {
			...commit("ccc", "unused", "bbb-commit"),
			bookmarks: [],
			empty: true,
		};
		const jj = fakeJj({
			fetchStack: async () => [bottom, top, workingCopy],
			workingCopyChangeId: async () => "ccc",
			listLocalBookmarks: async () => [{ name: "feat2", commitId: "bbb-commit" }],
		});
		const deps = {
			run: async () => ({ kind: "ok" as const, code: 0, stdout: "", stderr: "" }),
			ui: ui(),
			jj,
			nativeStack: fakeNativeStack(),
			github: fakeGithub(),
		} satisfies Parameters<typeof inspectStack>[1];
		const model = await inspectStack({ cwd: "/repo", top: "feat2" }, deps);
		assert.match(renderInspect(model), /3 jj changes → 1 PR slice/);

		const planned = await planStack({ cwd: "/repo", top: "feat2", remote: "origin" }, deps);
		assert.equal(planned.status, "ok");
		if (planned.status === "ok") assert.match(renderPlan(planned.plan), /3 jj changes → 1 PR slice/);
	});

	it("classifies an existing native stack as an appendable remote prefix", async () => {
		const prs = linearPrs(3);
		const remotePrefix = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.slice(0, 2).map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const planned = await planStack(
			{ cwd: "/repo", top: "feat3", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(3),
				github: fakeGithub({ listOpenPrs: async () => prs }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async ({ prNumber }) => (prNumber <= 12 ? remotePrefix : undefined),
					link: async () => remotePrefix,
					mergeThrough: async () => ({ status: "enqueued", stack: remotePrefix }),
				},
			},
		);
		assert.equal(planned.status, "ok");
		if (planned.status === "ok") assert.equal(planned.plan.nativeMembership.kind, "remote-prefix");
	});

	it("blocks native membership whose order diverges from local slices", async () => {
		const prs = linearPrs(2);
		const diverged = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: [...prs].reverse().map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const planned = await planStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(2),
				github: fakeGithub({ listOpenPrs: async () => prs }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => diverged,
					link: async () => diverged,
					mergeThrough: async () => ({ status: "enqueued", stack: diverged }),
				},
			},
		);
		assert.equal(planned.status, "blocked");
		if (planned.status === "blocked") {
			assert.ok(planned.blockers.some((blocker) => blocker.code === "native-stack-diverged"));
		}
	});

	it("requests remote bookmarks only for the stack's slices, in stack order", async () => {
		const requests: Array<{ remote: string; names: readonly string[] }> = [];
		const planned = await planStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj({
					listRemoteBookmarks: async (_cwd, remote, names) => {
						requests.push({ remote, names });
						return [];
					},
				}),
				github: fakeGithub(),
				nativeStack: fakeNativeStack(),
			},
		);
		assert.equal(planned.status, "ok", JSON.stringify(planned));
		assert.deepEqual(requests, [{ remote: "origin", names: ["feat1", "feat2"] }]);
	});

	it("keeps the plan ID stable across unrelated remote bookmarks but not in-stack changes", async () => {
		const planIdFor = async (backing: readonly BookmarkTarget[]) => {
			const planned = await planStack(
				{ cwd: "/repo", top: "feat2", remote: "origin" },
				{
					run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
					ui: ui(),
					jj: fakeJj({
						// Honors the adapter contract: only rows whose names were requested.
						listRemoteBookmarks: async (_cwd, _remote, names) => backing.filter((row) => names.includes(row.name)),
					}),
					github: fakeGithub(),
					nativeStack: fakeNativeStack(),
				},
			);
			assert.equal(planned.status, "ok", JSON.stringify(planned));
			return planned.status === "ok" ? planned.plan.planId : "";
		};
		const stack = [
			{ name: "feat1", commitId: "aaa-commit" },
			{ name: "feat2", commitId: "bbb-commit" },
		];
		const base = await planIdFor(stack);
		assert.equal(await planIdFor([...stack, { name: "other-branch", commitId: "zzz" }]), base);
		assert.notEqual(await planIdFor([{ name: "feat1", commitId: "changed" }, stack[1]]), base);
	});

	it("requests open PRs only for the stack's slices and keeps the plan ID stable across unrelated open PRs", async () => {
		const requests: Array<readonly string[]> = [];
		const planIdFor = async (backing: readonly OpenPullRequest[]) => {
			const planned = await planStack(
				{ cwd: "/repo", top: "feat2", remote: "origin" },
				{
					run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
					ui: ui(),
					jj: fakeJj(),
					github: fakeGithub({
						listOpenPrs: async (_repo, heads) => {
							requests.push(heads);
							return backing.filter((pr) => heads.includes(pr.headRef));
						},
					}),
					nativeStack: fakeNativeStack(),
				},
			);
			assert.equal(planned.status, "ok", JSON.stringify(planned));
			return planned.status === "ok" ? planned.plan.planId : "";
		};
		const inStack = openPrs();
		const unrelated: OpenPullRequest = {
			number: 999,
			headRef: "someone/unrelated",
			headCommitId: "zzz-commit",
			baseRef: "main",
			title: "unrelated",
			draft: false,
			url: "https://example/999",
			headOwner: "o",
		};
		const base = await planIdFor(inStack);
		assert.deepEqual(requests, [["feat1", "feat2"]]);
		assert.equal(await planIdFor([...inStack, unrelated]), base);
		assert.notEqual(await planIdFor([{ ...inStack[0], draft: false }, inStack[1]]), base);
	});

	it("blocks a truncated publication plan", async () => {
		const planned = await planStack(
			{ cwd: "/repo", top: "feat2", remote: "origin", maxStack: 1 },
			{ run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }), ui: ui(), jj: fakeJj() },
		);
		assert.equal(planned.status, "blocked");
		if (planned.status === "blocked") assert.ok(planned.blockers.some((blocker) => blocker.code === "truncated"));
	});
});

describe("publishStack", () => {
	it("declines, blocks, and non-UI paths perform zero mutation", async () => {
		const jj = fakeJj();
		const github = fakeGithub();
		assert.equal(
			(
				await publishStack(
					{ cwd: "/repo", top: "feat2", remote: "origin" },
					{
						run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
						ui: ui({ hasUI: false }),
						jj,
						nativeStack: fakeNativeStack(),
						github,
					},
				)
			).status,
			"blocked",
		);
		assert.equal(
			(
				await publishStack(
					{ cwd: "/repo", top: "feat2", remote: "origin" },
					{
						run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
						ui: ui({ confirm: false }),
						jj,
						nativeStack: fakeNativeStack(),
						github,
					},
				)
			).status,
			"declined",
		);
		assert.deepEqual(jj.calls, []);
		assert.equal(github.comments.length, 0);
	});

	it("marks draft PRs ready when publish is asked to", async () => {
		const ready: number[] = [];
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", ready: true },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					markPrReady: async (_repo, prNumber) => {
						ready.push(prNumber);
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(ready, [11, 12]);
	});

	it("publishes from the model tool without prompting", async () => {
		const jj = fakeJj();
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: {
					...ui({ hasUI: false }),
					confirm: async () => {
						throw new Error("the model tool must not prompt");
					},
				},
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(jj.calls, ["push:feat1", "push:feat2"]);
	});

	it("links and reports a verified GitHub-native stack before completion", async () => {
		let linkCalls = 0;
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: linearPrs(2).map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: stackedJj(2),
				github: fakeGithub({ listOpenPrs: async () => linearPrs(2) }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => nativeStack,
					link: async (input) => {
						linkCalls++;
						assert.deepEqual(input.prNumbers, [11, 12]);
						return nativeStack;
					},
					mergeThrough: async () => ({ status: "merged", stack: nativeStack }),
				},
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed", JSON.stringify(result));
		if (result.status !== "completed") return;
		assert.equal(linkCalls, 1);
		assert.equal(result.publication.nativeStackNumber, 17);
		assert.ok(result.completedActions.some((action) => action.kind === "link-native-stack"));
	});

	it("replans under the lock, refuses a stale model-tool publication, and releases", async () => {
		const events: string[] = [];
		let remoteReads = 0;
		const jj = fakeJj({
			listRemoteBookmarks: async () => {
				remoteReads++;
				events.push(`plan-${remoteReads}`);
				return remoteReads === 1 ? [] : [{ name: "feat2", commitId: "changed" }];
			},
		});
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: () => {
					events.push("acquire");
					return {
						ok: true,
						lock: {
							release: () => {
								events.push("release");
								return { ok: true };
							},
						},
					};
				},
			},
		);
		assert.equal(result.status, "stale");
		assert.deepEqual(events, ["plan-1", "acquire", "plan-2", "release"]);
		assert.deepEqual(jj.calls, []);
	});

	it("creates draft PRs with generated slice metadata and comments that include every returned number", async () => {
		const created: Array<{ bookmark: string; title: string; body: string }> = [];
		const github = fakeGithub({
			createDraftPr: async (input) => {
				created.push({ bookmark: input.ref, title: input.title, body: input.body });
				return {
					number: input.ref === "feat1" ? 11 : 12,
					headRef: input.ref,
					headCommitId: input.ref === "feat1" ? "aaa-commit" : "bbb-commit",
					baseRef: input.base,
					title: input.title,
					draft: true,
					url: `https://example/${input.ref}`,
					headOwner: "o",
				};
			},
		});
		const metadataRequests: Array<{ bookmark: string; baseRevset: string }> = [];
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
				generatePrMetadata: async (request) => {
					metadataRequests.push({ bookmark: request.bookmark, baseRevset: request.baseRevset });
					return {
						title: `Title for ${request.bookmark}`,
						body: `## Summary\n\n- Summary for ${request.bookmark}.\n\n## Review guide\n\n1. **Flow** — Verify ${request.bookmark}.`,
					};
				},
			},
		);
		assert.equal(result.status, "completed");
		if (result.status !== "completed") return;
		assert.deepEqual(
			result.publication.pullRequests.map((pr) => pr.prNumber),
			[11, 12],
		);
		assert.deepEqual(metadataRequests, [
			{ bookmark: "feat1", baseRevset: "trunk()" },
			{ bookmark: "feat2", baseRevset: 'bookmarks(exact:"feat1")' },
		]);
		assert.deepEqual(created, [
			{
				bookmark: "feat1",
				title: "Title for feat1",
				body: "## Summary\n\n- Summary for feat1.\n\n## Review guide\n\n1. **Flow** — Verify feat1.",
			},
			{
				bookmark: "feat2",
				title: "Title for feat2",
				body: "## Summary\n\n- Summary for feat2.\n\n## Review guide\n\n1. **Flow** — Verify feat2.",
			},
		]);
		assert.equal(github.comments.length, 2);
		for (const body of github.comments) {
			assert.match(body, /#11/);
			assert.match(body, /#12/);
		}
	});

	it("rejects metadata that does not conform to the repository template before the first remote mutation", async () => {
		const jj = fakeJj();
		let created = false;
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					createDraftPr: async () => {
						created = true;
						throw new Error("must not create");
					},
				}),
				loadRepositoryPrTemplate: () => ({
					path: ".github/pull_request_template.md",
					source: "### What changed?\n",
					requiresConventionalTitle: false,
					minimumDescriptionWords: undefined,
				}),
				generatePrMetadata: async () => ({
					title: "Add feature",
					body: "## Summary\n\n- Wrong shape.",
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "failed");
		assert.deepEqual(jj.calls, []);
		assert.equal(created, false);
		if (result.status === "failed") assert.match(result.error, /required template fragment/);
	});

	it("fails metadata generation before the first remote mutation", async () => {
		const jj = fakeJj();
		let created = false;
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					createDraftPr: async () => {
						created = true;
						throw new Error("must not create");
					},
				}),
				generatePrMetadata: async () => {
					throw new Error("model unavailable");
				},
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "failed");
		assert.deepEqual(jj.calls, []);
		assert.equal(created, false);
	});

	it("detects a stale plan if the stack changes while metadata is generating", async () => {
		let callCount = 0;
		const jj = fakeJj({
			listLocalBookmarks: async () => {
				callCount++;
				if (callCount > 2) {
					return [
						{ name: "feat1", commitId: "aaa-commit" },
						{ name: "feat2", commitId: "ccc-commit" },
					];
				}
				return [
					{ name: "feat1", commitId: "aaa-commit" },
					{ name: "feat2", commitId: "bbb-commit" },
				];
			},
		});
		let created = false;
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					createDraftPr: async () => {
						created = true;
						throw new Error("must not create");
					},
				}),
				generatePrMetadata: async (request) => ({
					title: `Title for ${request.bookmark}`,
					body: `## Summary\n\n- Summary.\n\n## Review guide\n\n1. **Flow** — Verify.`,
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "stale");
		assert.deepEqual(jj.calls, []);
		assert.equal(created, false);
	});

	it("repairs only a wrong base and leaves existing title/draft untouched", async () => {
		const existing: OpenPullRequest[] = [
			{
				number: 11,
				headRef: "feat1",
				headCommitId: "aaa-commit",
				baseRef: "old",
				title: "Keep me",
				draft: true,
				url: "https://example/11",
				headOwner: "o",
			},
			{
				number: 12,
				headRef: "feat2",
				headCommitId: "bbb-commit",
				baseRef: "feat1",
				title: "Also keep",
				draft: true,
				url: "https://example/12",
				headOwner: "o",
			},
		];
		let updated: { prNumber: number; base: string } | undefined;
		const github = fakeGithub({
			listOpenPrs: async () => existing,
			createDraftPr: async () => {
				throw new Error("should not create");
			},
			updatePrBase: async (input) => {
				updated = { prNumber: input.prNumber, base: input.base };
			},
		});
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj({
					listRemoteBookmarks: async () => [
						{ name: "feat1", commitId: "aaa-commit" },
						{ name: "feat2", commitId: "bbb-commit" },
					],
				}),
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(updated, { prNumber: 11, base: "main" });
	});

	it("returns stale after confirmation when the fresh plan differs", async () => {
		let remoteBookmarks: BookmarkTarget[] = [];
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: {
					...ui(),
					confirm: async () => {
						remoteBookmarks = [{ name: "feat2", commitId: "changed" }];
						return true;
					},
				},
				jj: fakeJj({
					listRemoteBookmarks: async () => remoteBookmarks,
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "stale");
	});

	it("skips comments when the authenticated user is unknown", async () => {
		let wrote = false;
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					getAuthenticatedUser: async () => undefined,
					createOrUpdateComment: async () => {
						wrote = true;
						return { id: 1 };
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(wrote, false);
		if (result.status === "completed") {
			assert.ok(result.commentErrors?.some((error) => /authenticated GitHub user/.test(error)));
		}
	});

	it("reports comment write failures on an otherwise completed publication", async () => {
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					createOrUpdateComment: async () => {
						throw new Error("comment API failed");
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		if (result.status === "completed") {
			assert.ok(result.commentErrors?.some((error) => /comment API failed/.test(error)));
			assert.equal(result.publication.pullRequests.length, 2);
		}
	});

	it("keeps an indeterminate navigation-comment write as a non-fatal publication error", async () => {
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					createOrUpdateComment: async () => {
						throw new GitHubError("comment acceptance unknown", "indeterminate");
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		if (result.status === "completed") {
			assert.ok(result.commentErrors?.some((error) => /acceptance unknown/.test(error)));
			assert.equal(result.publication.pullRequests.length, 2);
		}
	});

	it("reports a conclusive first action failure as failed", async () => {
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj({
					pushBookmark: async () => {
						throw new Error("push rejected");
					},
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "failed");
		assert.deepEqual(result.status === "failed" ? result.completedActions : undefined, []);
	});

	it("reports cancellation between actions as partial progress", async () => {
		const controller = new AbortController();
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj({
					pushBookmark: async () => {
						controller.abort();
					},
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				signal: controller.signal,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "partial");
		if (result.status === "partial") {
			assert.deepEqual(result.completedActions, [{ kind: "push-bookmark", ref: "feat1" }]);
			assert.equal(result.failedAction.kind, "create-draft-pr");
			assert.match(result.failedAction.error, /cancelled/i);
		}
	});

	it("stops later core actions and comment writes after the first conclusive failure", async () => {
		const jj = fakeJj({
			pushBookmark: async (_cwd, _remote, bookmark) => {
				jj.calls.push(`push:${bookmark}`);
				if (bookmark === "feat2") throw new Error("network");
			},
		});
		const github = fakeGithub();
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "partial");
		if (result.status === "partial") {
			assert.ok(result.completedActions.some((action) => action.kind === "create-draft-pr"));
			assert.equal(result.failedAction.kind, "push-bookmark");
		}
		assert.equal(github.comments.length, 0);
	});

	it("is cancelled before an action starts and indeterminate after a mutator starts", async () => {
		const controller = new AbortController();
		const cancelled = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: {
					...ui(),
					confirm: async () => {
						controller.abort();
						return true;
					},
				},
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				signal: controller.signal,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(cancelled.status, "cancelled");

		const github = fakeGithub({
			createDraftPr: async () => {
				throw new GitHubError("timeout after POST", "indeterminate");
			},
		});
		const indeterminate = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(indeterminate.status, "indeterminate");
	});

	it("replans residual actions after a partial first publication", async () => {
		const existing: OpenPullRequest[] = [
			{
				number: 11,
				headRef: "feat1",
				headCommitId: "aaa-commit",
				baseRef: "main",
				title: "First",
				draft: true,
				url: "https://example/11",
				headOwner: "o",
			},
		];
		const planned = await planStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: fakeJj({
					listRemoteBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => existing }),
			},
		);
		assert.equal(planned.status, "ok");
		if (planned.status !== "ok") return;
		assert.deepEqual(
			planned.plan.actions.map((action) => action.kind),
			["push-bookmark", "create-draft-pr"],
		);
		assert.equal(planned.plan.actions[0].kind === "push-bookmark" && planned.plan.actions[0].bookmark, "feat2");
	});
});

describe("publication lock", () => {
	it("reports publication as busy when the lock is held", async () => {
		const jj = fakeJj();
		const github = fakeGithub();
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: () => ({
					ok: false,
					holder: { pid: 42, startedAt: "2025-06-01T00:00:00.000Z" },
				}),
			},
		);
		assert.equal(result.status, "busy");
		if (result.status === "busy") assert.match(result.message, /pid 42/);
		// No remote mutation ran
		assert.deepEqual(jj.calls, []);
		assert.equal(github.comments.length, 0);
	});

	it("reports lock filesystem failures without remote mutation", async () => {
		const jj = fakeJj();
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: () => {
					throw new Error("permission denied");
				},
			},
		);
		assert.deepEqual(result, {
			status: "failed",
			error:
				"Unable to acquire the repository lock: Could not acquire the repository publication lock: permission denied",
		});
		assert.deepEqual(jj.calls, []);
	});

	it("keys the lock by jj's canonical common Git directory", async () => {
		let lockKey: string | undefined;
		const commands: string[][] = [];
		const result = await publishStackFromTool(
			{ cwd: "/workspaces/task", top: "feat2", remote: "origin" },
			{
				run: async (argv, options) => {
					commands.push([...argv]);
					assert.equal(options.cwd, "/workspaces/task");
					assert.equal(options.timeoutMs, 8_000);
					return { kind: "ok", code: 0, stdout: "/repo/.git\n", stderr: "" };
				},
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				generatePrMetadata: async () => ({ title: "Add feature", body: "Test metadata" }),
				realpath: (path) => `/canonical${path}`,
				acquirePublicationLock: (repositoryPath) => {
					lockKey = repositoryPath;
					return { ok: true, lock: { release: () => ({ ok: true }) } };
				},
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(lockKey, "/canonical/repo/.git");
		assert.deepEqual(commands, [
			["jj", "git", "root"],
			["git", "--git-dir=/repo/.git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
		]);
	});

	it("reports a failed lock cleanup as an outcome warning", async () => {
		const result = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: () => ({
					ok: true,
					lock: { release: () => ({ ok: false, error: "permission denied" }) },
				}),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(result.warnings, [
			"Repository lock cleanup failed: permission denied. Remove the lock file manually if later publications or landings report busy.",
		]);
	});

	it("releases the lock on success and on publication failure", async () => {
		// Success path
		let released = false;
		const successResult = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: () => ({
					ok: true,
					lock: {
						release() {
							released = true;
							return { ok: true };
						},
					},
				}),
			},
		);
		assert.equal(successResult.status, "completed");
		assert.equal(released, true);

		// Conclusive first-action failure path
		let releasedOnFailure = false;
		const failureResult = await publishStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj({
					pushBookmark: async () => {
						throw new Error("push failure");
					},
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				acquirePublicationLock: () => ({
					ok: true,
					lock: {
						release() {
							releasedOnFailure = true;
							return { ok: true };
						},
					},
				}),
			},
		);
		assert.equal(failureResult.status, "failed");
		assert.equal(releasedOnFailure, true);
	});
});

describe("navigation comment reconciliation concurrency", () => {
	it("caps concurrent comment reads at four", async () => {
		let activeReads = 0;
		let peakReads = 0;
		const result = await publishStack(
			{ cwd: "/repo", top: "feat6", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(6),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => linearPrs(6),
					getPrComments: async () => {
						activeReads += 1;
						peakReads = Math.max(peakReads, activeReads);
						await delay(20);
						activeReads -= 1;
						return [];
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(peakReads, 4);
	});

	it("reduces prior navigation history in published order, not completion order", async () => {
		const firstLongest = [
			navEntry(101, "old-b1"),
			navEntry(102, "old-b2"),
			navEntry(103, "old-b3"),
			navEntry(104, "old-b4"),
			navEntry(11, "feat1", "draft"),
		];
		const tiedLater = [
			navEntry(201, "old-c1"),
			navEntry(202, "old-c2"),
			navEntry(203, "old-c3"),
			navEntry(204, "old-c4"),
			navEntry(11, "feat1", "draft"),
		];
		const shorter = [navEntry(301, "old-a1"), navEntry(11, "feat1", "draft")];
		const github = fakeGithub({
			listOpenPrs: async () => linearPrs(4),
			getPrComments: async (_repo, prNumber) => {
				if (prNumber === 11) {
					await delay(40);
					return [kstackComment(firstLongest)];
				}
				if (prNumber === 12) {
					await delay(5);
					return [kstackComment(shorter)];
				}
				if (prNumber === 13) {
					await delay(10);
					return [kstackComment(tiedLater)];
				}
				await delay(15);
				return [];
			},
		});
		const result = await publishStack(
			{ cwd: "/repo", top: "feat4", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(4),
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		const written = parseNavigationCommentEntries(github.comments[0] ?? "");
		assert.deepEqual(
			written.slice(0, 4).map((entry) => entry.bookmark),
			["old-b1", "old-b2", "old-b3", "old-b4"],
		);
	});

	it("finishes every comment and status read before serial comment writes", async () => {
		let outstandingReads = 0;
		let peakWrites = 0;
		let activeWrites = 0;
		let writeStartedDuringReads = false;
		const prior = [navEntry(101, "old-1"), navEntry(102, "old-2"), navEntry(11, "feat1", "draft")];
		const result = await publishStack(
			{ cwd: "/repo", top: "feat3", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(3),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => linearPrs(3),
					getPrComments: async () => {
						outstandingReads += 1;
						await delay(15);
						outstandingReads -= 1;
						return [kstackComment(prior)];
					},
					getPrStatus: async () => {
						outstandingReads += 1;
						await delay(15);
						outstandingReads -= 1;
						return "open";
					},
					createOrUpdateComment: async (input) => {
						if (outstandingReads > 0) writeStartedDuringReads = true;
						activeWrites += 1;
						peakWrites = Math.max(peakWrites, activeWrites);
						await delay(10);
						activeWrites -= 1;
						return { id: input.existingCommentId ?? 1 };
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(writeStartedDuringReads, false);
		assert.equal(peakWrites, 1);
	});

	it("caps ancestor status reads at four and skips duplicates, merged, and active PRs", async () => {
		let activeStatus = 0;
		let peakStatus = 0;
		const statusCalls: number[] = [];
		const prior = [
			navEntry(101, "old-1"),
			navEntry(102, "old-2"),
			navEntry(103, "old-3"),
			navEntry(104, "old-4"),
			navEntry(105, "old-5"),
			navEntry(102, "old-2-dup"),
			navEntry(106, "old-merged", "merged"),
			navEntry(11, "feat1", "draft"),
			navEntry(12, "feat2", "draft"),
		];
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(2),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => linearPrs(2),
					getPrComments: async () => [kstackComment(prior)],
					getPrStatus: async (_repo, prNumber) => {
						statusCalls.push(prNumber);
						activeStatus += 1;
						peakStatus = Math.max(peakStatus, activeStatus);
						await delay(20);
						activeStatus -= 1;
						return "open";
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(
			[...statusCalls].sort((left, right) => left - right),
			[101, 102, 103, 104, 105],
		);
		assert.equal(statusCalls.length, 5);
		assert.equal(peakStatus, 4);
	});

	it("stops comment writes after the first write failure", async () => {
		const attempted: number[] = [];
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(2),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => linearPrs(2),
					createOrUpdateComment: async (input) => {
						attempted.push(input.prNumber);
						throw new Error("comment write failed");
					},
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(attempted, [11]);
	});

	it("keeps successful writes and unknown ancestor status after independent read failures", async () => {
		const written: number[] = [];
		let writtenBody = "";
		const prior = [
			navEntry(101, "old-1"),
			navEntry(102, "old-2"),
			navEntry(11, "feat1", "draft"),
			navEntry(12, "feat2", "draft"),
		];
		const github = fakeGithub({
			listOpenPrs: async () => linearPrs(2),
			getPrComments: async (_repo, prNumber) => {
				if (prNumber === 12) throw new Error("comments unavailable");
				return [kstackComment(prior)];
			},
			getPrStatus: async (_repo, prNumber) => {
				if (prNumber === 101) throw new Error("status unavailable");
				return "open";
			},
			createOrUpdateComment: async (input) => {
				written.push(input.prNumber);
				writtenBody = input.body;
				return { id: 1 };
			},
		});
		const result = await publishStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj: stackedJj(2),
				nativeStack: fakeNativeStack(),
				github,
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(written, [11]);
		if (result.status === "completed") {
			assert.ok(result.commentErrors?.includes("PR #12: comments unavailable"));
			assert.ok(result.commentErrors?.includes("status unavailable"));
		}
		const writtenEntries = parseNavigationCommentEntries(writtenBody);
		assert.equal(writtenEntries.find((entry) => entry.prNumber === 101)?.status, "unknown");
		assert.equal(writtenEntries.find((entry) => entry.prNumber === 102)?.status, "open");
	});
});

describe("sync and advance", () => {
	it("rebases only the selected stack after a confirmed fetch", async () => {
		const jj = fakeJj();
		const result = await syncStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{ run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }), ui: ui(), jj, github: fakeGithub() },
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(jj.calls, ["fetch", "rebase"]);
	});

	it("reports a partial sync when a later step fails after fetch", async () => {
		const jj = fakeJj();
		let fetched = false;
		const fetchRemote = jj.fetchRemote;
		jj.fetchRemote = async (...args) => {
			await fetchRemote(...args);
			fetched = true;
		};
		jj.resolveRevset = async (_cwd, revset) => {
			if (fetched) throw new JjError("resolve failed");
			return revset === "trunk()" ? "trunk" : `${revset}-id`;
		};
		const result = await syncStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{ run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }), ui: ui(), jj, github: fakeGithub() },
		);
		assert.equal(result.status, "partial");
		assert.deepEqual(jj.calls, ["fetch"]);
	});

	it("does not let a concurrent abort override a conclusive sync failure", async () => {
		const controller = new AbortController();
		const jj = fakeJj();
		let fetched = false;
		const fetchRemote = jj.fetchRemote;
		jj.fetchRemote = async (...args) => {
			await fetchRemote(...args);
			fetched = true;
		};
		jj.resolveRevset = async (_cwd, revset) => {
			if (fetched) {
				controller.abort();
				throw new JjError("conclusive lookup failure");
			}
			return revset === "trunk()" ? "trunk" : `${revset}-id`;
		};
		const result = await syncStack(
			{ cwd: "/repo", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub(),
				signal: controller.signal,
			},
		);
		assert.equal(result.status, "partial");
		assert.match(result.status === "partial" ? result.error : "", /conclusive lookup failure/);
	});

	it("does not abandon a stack that inspection found conflicted", async () => {
		const conflicted = { ...commit("aaa", "feat1"), conflict: true };
		const jj = fakeJj({
			fetchStack: async () => [conflicted, commit("bbb", "feat2")],
		});
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listPrsForHead: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "blocked");
		assert.deepEqual(jj.calls, []);
	});

	it("does not trust a historical merged PR for a reused bookmark", async () => {
		const jj = fakeJj();
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listPrsForHead: async () => [
						{
							number: 3,
							headRef: "feat1",
							headCommitId: "historical-commit",
							baseRef: "main",
							title: "old",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "blocked");
		assert.deepEqual(jj.calls, []);
	});

	it("does not abandon when GitHub says the PR is still open", async () => {
		const jj = fakeJj();
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "open",
				}),
			},
		);
		assert.equal(result.status, "blocked");
		assert.deepEqual(jj.calls, []);
	});

	it("abandons through the merged bookmark before fetch", async () => {
		const jj = fakeJj();
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(jj.calls, ["abandon:trunk..feat1", "fetch", "rebase"]);
	});

	it("abandons through the selected trunk revset, not a hardcoded trunk()", async () => {
		const jj = fakeJj({
			resolveRevset: async (_cwd, revset) => (revset === "main@origin" ? "custom-trunk" : `${revset}-id`),
			fetchStack: async () => [commit("aaa", "feat1", "custom-trunk"), commit("bbb", "feat2", "aaa-commit")],
		});
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin", trunk: "main@origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "completed");
		assert.ok(jj.calls.includes("abandon:custom-trunk..feat1"));
	});

	it("does not abandon unmerged predecessors when a middle bookmark is merged", async () => {
		const jj = fakeJj({
			fetchStack: async () => [commit("aaa", "feat1"), commit("bbb", "feat2"), commit("ccc", "feat3")],
			listLocalBookmarks: async () => [
				{ name: "feat1", commitId: "aaa-commit" },
				{ name: "feat2", commitId: "bbb-commit" },
				{ name: "feat3", commitId: "ccc-commit" },
			],
		});
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat2", top: "feat3", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listPrsForHead: async (_repo, head) =>
						head === "feat2"
							? [
									{
										number: 12,
										headRef: "feat2",
										headCommitId: "bbb-commit",
										baseRef: "feat1",
										title: "x",
										draft: false,
										url: "u",
										headOwner: "o",
									},
								]
							: [],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "blocked");
		if (result.status === "blocked") {
			assert.ok(result.blockers.some((blocker) => /unmerged predecessor|bottom|prefix/i.test(blocker.message)));
		}
		assert.deepEqual(jj.calls, []);
	});

	it("reports a partial advance when fetch fails after abandon", async () => {
		const jj = fakeJj({
			fetchRemote: async () => {
				throw new JjError("fetch failed");
			},
		});
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat2", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listPrsForHead: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "partial");
		assert.deepEqual(jj.calls, ["abandon:trunk..feat1"]);
	});

	it("reports an empty remainder when the merged bookmark was the top", async () => {
		const jj = fakeJj({
			fetchStack: async () => [commit("aaa", "feat1")],
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
		});
		const result = await advanceStack(
			{ cwd: "/repo", merged: "feat1", top: "feat1", remote: "origin" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [
						{
							number: 11,
							headRef: "feat1",
							headCommitId: "aaa-commit",
							baseRef: "main",
							title: "x",
							draft: false,
							url: "u",
							headOwner: "o",
						},
					],
					getPrStatus: async () => "merged",
				}),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(jj.calls, ["abandon:trunk..feat1", "fetch"]);
	});
});

describe("landStack", () => {
	for (const available of [false, true]) {
		it(`blocks an ${available ? "unlinked" : "unavailable"} native stack without delegating individual merges`, async () => {
			const jj = fakeJj();
			const result = await landStackFromTool(
				{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
				{
					run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
					acquirePublicationLock: permissiveLock(),
					ui: ui({ hasUI: false }),
					jj,
					github: fakeGithub({ listOpenPrs: async () => openPrs() }),
					nativeStack: fakeNativeStack({
						preflight: async () =>
							available
								? { status: "available", version: "0.1.0" }
								: { status: "unavailable", reason: "extension missing" },
					}),
					landFrontier: async () => {
						assert.fail("Multi-PR landing must not fall back to individual merges");
					},
				},
			);
			assert.equal(result.status, "blocked");
			if (result.status === "blocked") assert.equal(result.blockers[0]?.code, "native-stack-unavailable");
			assert.deepEqual(jj.calls, []);
		});
	}

	it("blocks a mismatched base chain before any mutation", async () => {
		const jj = fakeJj();
		const github = fakeGithub({
			listOpenPrs: async () => [{ ...openPrs()[0] }, { ...openPrs()[1], baseRef: "wrong" }],
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				github,
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "blocked");
		if (result.status === "blocked") {
			assert.ok(result.blockers.some((blocker) => blocker.code === "base-chain-mismatch"));
		}
		assert.deepEqual(jj.calls, []);
	});

	it("classifies native preparation failures instead of rejecting", async () => {
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				github: fakeGithub({ listOpenPrs: async () => openPrs() }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => {
						throw new NativeStackError("inspection timed out", "indeterminate");
					},
					link: async () => {
						throw new Error("unreachable");
					},
					mergeThrough: async () => ({ status: "failed", error: "unreachable" }),
				},
			},
		);
		assert.equal(result.status, "indeterminate");
	});

	it("does not mark drafts ready when readiness preparation is unavailable", async () => {
		let readyCalls = 0;
		const prs = openPrs();
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				github: fakeGithub({
					listOpenPrs: async () => prs,
					markPrReady: async () => {
						readyCalls++;
					},
				}),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => nativeStack,
					link: async () => nativeStack,
					mergeThrough: async () => ({ status: "enqueued", stack: nativeStack }),
				},
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "blocked");
		assert.equal(readyCalls, 0);
	});

	it("marks a confirmed draft ready only after readiness capability responds", async () => {
		const prs = openPrs();
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const prepared: number[] = [];
		const markedReady: number[] = [];
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				github: fakeGithub({
					listOpenPrs: async () => prs,
					markPrReady: async (_repo, prNumber) => {
						markedReady.push(prNumber);
					},
				}),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => nativeStack,
					link: async () => nativeStack,
					mergeThrough: async () => ({ status: "enqueued", stack: nativeStack }),
				},
				preparePr: async ({ repository, prNumber, expectedHeadSha }) => {
					assert.equal(repository, "o/r");
					prepared.push(prNumber);
					const ready = readyPr(prNumber, expectedHeadSha, prNumber === 11 ? "feat1" : "feat2");
					if (prNumber === 11 && prepared.filter((number) => number === 11).length === 1) {
						const draftOutcome: AutopilotResult = {
							...ready,
							status: "incomplete",
							mergeReady: false,
							blockedReasons: ["draft"],
							prState: ready.prState ? { ...ready.prState, isDraft: true } : undefined,
						};
						return { handled: true, outcome: draftOutcome };
					}
					return { handled: true, outcome: ready };
				},
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "queued");
		assert.deepEqual(markedReady, [11]);
		assert.deepEqual(prepared, [11, 11, 12]);
	});

	it("submits one native stack merge and preserves jj state while queued", async () => {
		const jj = fakeJj();
		const prs = openPrs();
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: pr.draft,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		let inspectionCount = 0;
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				github: fakeGithub({ listOpenPrs: async () => prs }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => {
						inspectionCount++;
						// The plan and the locked re-plan see the same stack; only apply's readiness re-check learns the base SHA.
						return inspectionCount <= 2 ? nativeStack : { ...nativeStack, baseSha: "trunk-sha" };
					},
					link: async () => nativeStack,
					mergeThrough: async () => ({ status: "enqueued", stack: nativeStack }),
				},
				preparePr: async ({ prNumber, expectedHeadSha }) => ({
					handled: true,
					outcome: readyPr(prNumber, expectedHeadSha, prNumber === 11 ? "feat1" : "feat2"),
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "queued");
		assert.deepEqual(jj.calls, []);
	});

	it("skips readiness preparation for an already-merged native prefix", async () => {
		const prs = openPrs().map((pr, index) => (index === 0 ? { ...pr, draft: false } : pr));
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.map((pr, index) => ({
				number: pr.number,
				state: index === 0 ? ("closed" as const) : ("open" as const),
				draft: pr.draft,
				...(index === 0 ? { mergedAt: "2026-01-01" } : undefined),
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const prepared: number[] = [];
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj: fakeJj(),
				github: fakeGithub({
					listOpenPrs: async () => [prs[1]],
					listPrsForHead: async (_repo, head) => (head === "feat1" ? [prs[0]] : [prs[1]]),
					getPrStatus: async (_repo, prNumber) => (prNumber === 11 ? "merged" : "open"),
				}),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => nativeStack,
					link: async () => nativeStack,
					mergeThrough: async () => ({ status: "enqueued", stack: nativeStack }),
				},
				preparePr: async ({ prNumber, expectedHeadSha }) => {
					prepared.push(prNumber);
					return { handled: true, outcome: readyPr(prNumber, expectedHeadSha, "feat2") };
				},
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "queued");
		assert.deepEqual(prepared, [12]);
	});

	it("settles the complete jj range once after a direct native merge", async () => {
		const jj = fakeJj();
		const prs = openPrs().map((pr) => ({ ...pr, draft: false }));
		const nativeStack = {
			stackNumber: 17,
			baseRef: "main",
			open: true,
			pullRequests: prs.map((pr) => ({
				number: pr.number,
				state: "open" as const,
				draft: false,
				head: { ref: pr.headRef, sha: pr.headCommitId },
			})),
		};
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat2", remote: "origin", readiness: "check", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				ui: ui({ hasUI: false }),
				jj,
				github: fakeGithub({ listOpenPrs: async () => prs }),
				nativeStack: {
					baseUsesMergeQueue: async () => false,
					preflight: async () => ({ status: "available", version: "0.1.0" }),
					inspectForPullRequest: async () => nativeStack,
					link: async () => nativeStack,
					mergeThrough: async () => ({
						status: "merged",
						stack: {
							...nativeStack,
							pullRequests: nativeStack.pullRequests.map((pr) => ({ ...pr, mergedAt: "2026-01-01" })),
						},
					}),
				},
				preparePr: async ({ prNumber, expectedHeadSha }) => ({
					handled: true,
					outcome: readyPr(prNumber, expectedHeadSha, prNumber === 11 ? "feat1" : "feat2"),
				}),
				acquirePublicationLock: permissiveLock(),
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(jj.calls.slice(0, 2), ["abandon:trunk..feat2", "fetch"]);
	});

	it("takes the repository lock for single-PR landing", async () => {
		const stack = [commit("aaa", "feat1")];
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: () => ({ ok: false, holder: undefined }),
				ui: ui(),
				jj: fakeJj({
					fetchStack: async () => stack,
					listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => assert.fail("a busy lock must stop landing before any merge"),
			},
		);
		assert.equal(result.status, "busy");
	});

	it("returns stale without landing when the stack changes during confirmation", async () => {
		const stack = [commit("aaa", "feat1")];
		const prs = [openPrs()[0]];
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: {
					...ui(),
					confirm: async () => {
						prs[0] = { ...prs[0], draft: false };
						return true;
					},
				},
				jj: fakeJj({
					fetchStack: async () => stack,
					listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => prs }),
				landFrontier: async () => assert.fail("a stale plan must not land"),
			},
		);
		assert.equal(result.status, "stale");
	});

	it("asks for the merge method once across the plan and the locked re-plan", async () => {
		const stack = [commit("aaa", "feat1")];
		const selections: string[] = [];
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: {
					...ui(),
					select: async (title: string) => {
						selections.push(title);
						return "rebase";
					},
				},
				jj: fakeJj({
					fetchStack: async () => stack,
					listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
				}),
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [openPrs()[0]],
					getAllowedMergeMethods: async () => ["squash", "rebase"],
				}),
				landFrontier: async ({ method }) => {
					assert.equal(method, "rebase");
					return { handled: false };
				},
			},
		);
		assert.equal(result.status, "blocked");
		assert.deepEqual(selections, ["Select an allowed merge method"]);
	});

	it("lands one PR, advances, then deletes the remote branch", async () => {
		const calls: string[] = [];
		let stack = [commit("aaa", "feat1")];
		const prs = openPrs();
		const jj = fakeJj({
			fetchStack: async () => stack,
			listLocalBookmarks: async () => stack.map((item) => ({ name: item.bookmarks[0], commitId: item.commitId })),
			abandonRange: async (_cwd, trunk, merged) => {
				calls.push(`abandon:${trunk}..${merged}`);
				stack = stack.filter((item) => !item.bookmarks.includes(merged));
			},
		});
		const github = fakeGithub({
			listOpenPrs: async () => prs.filter((pr) => stack.some((item) => item.bookmarks.includes(pr.headRef))),
			updatePrBase: async (input) => {
				const pr = prs.find((item) => item.number === input.prNumber);
				if (pr) pr.baseRef = input.base;
			},
			deleteRemoteBranch: async (input) => {
				calls.push(`delete:${input.branch}`);
				return { kind: "deleted" as const };
			},
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github,
				landFrontier: async ({ prNumber, expectedBaseRef }) => {
					calls.push(`land:${prNumber}:${expectedBaseRef}`);
					return {
						handled: true,
						outcome: landed(prNumber, prNumber === 11 ? "aaa-commit" : "bbb-commit"),
					};
				},
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(
			calls.filter((item) => item.startsWith("land:") || item.startsWith("abandon:") || item.startsWith("delete:")),
			["land:11:main", "abandon:trunk..feat1", "delete:feat1"],
		);
	});

	it("rebases the selected stack's empty working-copy child onto refreshed trunk", async () => {
		const stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			resolveRevset: async (_cwd, revset) => (revset === "trunk()" ? "trunk" : "aaa-commit"),
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyChangeId: async () => "wc-change",
			workingCopyStatus: async () => ({
				commitId: "wc-commit",
				empty: true,
				bookmarked: false,
				parentCommitIds: ["aaa-commit"],
			}),
			isAncestor: async (_cwd, ancestor, descendant) => ancestor.startsWith("merge-") && descendant === "trunk",
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		assert.ok(jj.calls.includes("rebase-wc:trunk"));
		if (result.status === "completed") {
			assert.ok(result.completedMutations.includes("Rebased the empty working copy onto the refreshed trunk"));
		}
	});

	it("reports a final working-copy settlement failure as a warning", async () => {
		const stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			resolveRevset: async (_cwd, revset) => (revset === "trunk()" ? "trunk" : "aaa-commit"),
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyChangeId: async () => "wc-change",
			workingCopyStatus: async () => ({
				commitId: "wc-commit",
				empty: true,
				bookmarked: false,
				parentCommitIds: ["aaa-commit"],
			}),
			rebaseWorkingCopy: async () => {
				throw new Error("working copy moved");
			},
			isAncestor: async (_cwd, ancestor, descendant) => ancestor.startsWith("merge-") && descendant === "trunk",
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		if (result.status === "completed") {
			assert.ok(result.warnings?.some((warning) => /working copy moved/.test(warning)));
			assert.equal(
				result.completedMutations.some((line) => /working copy moved/.test(line)),
				false,
			);
		}
	});

	it("rebases an empty automation checkpoint bookmarked as the selected top", async () => {
		const stack = [commit("aaa", "feat1")];
		let statusReads = 0;
		let changeIdReads = 0;
		const jj = fakeJj({
			fetchStack: async () => stack,
			resolveRevset: async (_cwd, revset) => (revset === "trunk()" ? "trunk" : "aaa-commit"),
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyChangeId: async () => {
				changeIdReads++;
				return changeIdReads <= 2 ? "checkpoint-change" : "replacement-change";
			},
			workingCopyStatus: async () => {
				statusReads++;
				return statusReads === 1
					? { commitId: "aaa-commit", empty: true, bookmarked: true, parentCommitIds: ["parent-commit"] }
					: {
							commitId: "replacement-checkpoint",
							empty: true,
							bookmarked: false,
							parentCommitIds: ["trunk"],
						};
			},
			isAncestor: async (_cwd, ancestor) => ancestor.startsWith("merge-"),
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		assert.ok(jj.calls.includes("rebase-wc:trunk"));
	});

	it("reports a pre-land working-copy inspection failure without blocking landing", async () => {
		const stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyStatus: async () => {
				throw new Error("template error");
			},
			isAncestor: async (_cwd, ancestor, descendant) => ancestor.startsWith("merge-") && descendant === "trunk",
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		if (result.status === "completed") {
			assert.ok(result.warnings?.includes("Could not inspect the working copy before landing: template error"));
			assert.equal(
				result.completedMutations.includes("Could not inspect the working copy before landing: template error"),
				false,
			);
		}
	});

	it("leaves an empty working copy with intervening changes in place after the final land", async () => {
		const stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			resolveRevset: async (_cwd, revset) => (revset === "trunk()" ? "trunk" : "aaa-commit"),
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyChangeId: async () => "unrelated-change",
			workingCopyStatus: async () => ({
				commitId: "unrelated-commit",
				empty: true,
				bookmarked: false,
				parentCommitIds: ["intervening-commit"],
			}),
			isAncestor: async (_cwd, ancestor, descendant) => ancestor.startsWith("merge-") && descendant === "trunk",
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(
			jj.calls.some((call) => call.startsWith("rebase-wc:")),
			false,
		);
	});

	it("leaves a bookmarked or non-empty working copy in place after the final land", async () => {
		const stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			listLocalBookmarks: async () => [{ name: "feat1", commitId: "aaa-commit" }],
			workingCopyStatus: async () => ({
				commitId: "wc-commit",
				empty: false,
				bookmarked: true,
				parentCommitIds: ["aaa-commit"],
			}),
			isAncestor: async (_cwd, ancestor) => ancestor.startsWith("merge-"),
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => [openPrs()[0]] }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		assert.equal(
			jj.calls.some((call) => call.startsWith("rebase-wc:")),
			false,
		);
	});

	it("settles an already-merged single PR without delegating another merge", async () => {
		const calls: string[] = [];
		let stack = [commit("aaa", "feat1")];
		const prs = openPrs().map((pr) => (pr.number === 11 ? { ...pr, draft: false } : pr));
		const jj = fakeJj({
			fetchStack: async () => stack,
			listLocalBookmarks: async () => stack.map((item) => ({ name: item.bookmarks[0], commitId: item.commitId })),
			abandonRange: async (_cwd, trunk, merged) => {
				calls.push(`abandon:${trunk}..${merged}`);
				stack = stack.filter((item) => !item.bookmarks.includes(merged));
			},
		});
		const github = fakeGithub({
			listOpenPrs: async () =>
				prs.filter((pr) => pr.headRef !== "feat1" && stack.some((item) => item.bookmarks.includes(pr.headRef))),
			listPrsForHead: async (_repo, head) => prs.filter((pr) => pr.headRef === head),
			getPrStatus: async (_repo, prNumber) => (prNumber === 11 ? "merged" : "open"),
			updatePrBase: async (input) => {
				const pr = prs.find((item) => item.number === input.prNumber);
				if (pr) pr.baseRef = input.base;
			},
		});
		const result = await landStackFromTool(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: {
					...ui({ hasUI: false }),
					confirm: async () => {
						throw new Error("the model tool must not prompt");
					},
				},
				jj,
				nativeStack: fakeNativeStack(),
				github,
				landFrontier: async () => {
					assert.fail("An already-merged PR must not submit another merge");
				},
			},
		);
		assert.equal(result.status, "completed");
		assert.deepEqual(calls, ["abandon:trunk..feat1"]);
	});

	it("preserves delegated cancellation and indeterminate outcomes", async () => {
		for (const expected of ["cancelled", "indeterminate"] as const) {
			const result = await landStack(
				{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
				{
					run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
					acquirePublicationLock: permissiveLock(),
					ui: ui(),
					jj: fakeJj({ fetchStack: async () => [commit("aaa", "feat1")] }),
					nativeStack: fakeNativeStack(),
					github: fakeGithub({ listOpenPrs: async () => openPrs() }),
					landFrontier: async () => ({
						handled: true,
						outcome: {
							status: expected === "cancelled" ? "aborted" : "indeterminate",
							frontiers: [],
							autopilotRan: true,
							remainingRefs: [],
							completedMutations: [],
							blockers: [expected === "cancelled" ? "cancelled" : "merge acceptance unknown"],
						},
					}),
				},
			);
			assert.equal(result.status, expected);
		}
	});

	it("stops without advancing when land reports partially-landed", async () => {
		const jj = fakeJj({ fetchStack: async () => [commit("aaa", "feat1")] });
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => openPrs() }),
				landFrontier: async () => ({
					handled: true,
					outcome: {
						status: "partially-landed",
						frontiers: [
							{
								prNumber: 11,
								url: "https://example/11",
								expectedHeadSha: "aaa-commit",
								method: "squash",
								state: "queued",
							},
						],
						autopilotRan: true,
						remainingRefs: [],
						completedMutations: ["GitHub accepted merge/queue request for PR #11"],
						blockers: ["unverified"],
					},
				}),
			},
		);
		assert.equal(result.status, "partial");
		assert.deepEqual(jj.calls, []);
	});

	it("keeps structured progress when trunk ancestry lookup throws", async () => {
		const jj = fakeJj({
			fetchStack: async () => [commit("aaa", "feat1")],
			isAncestor: async () => {
				throw new JjError("lookup failed");
			},
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => openPrs() }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "partial");
		if (result.status === "partial") {
			assert.match(result.error, /lookup failed/);
			assert.equal(result.frontiers[0]?.prNumber, 11);
			assert.equal(result.frontiers[0]?.state, "landed");
			assert.ok(result.completedMutations.some((line) => /accepted merge\/queue request for PR #11/.test(line)));
			assert.ok(result.recoveryOperationIds.length > 0);
		}
	});

	it("does not advance when the merged PR head differs from the pinned head", async () => {
		const jj = fakeJj({
			fetchStack: async () => [commit("aaa", "feat1")],
			abandonRange: async () => {
				throw new Error("advance must not run");
			},
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => openPrs(),
					getMergeCommit: async () => ({
						merged: true,
						mergeCommitOid: "merge-11",
						headCommitId: "different-head",
						headRef: "feat1",
					}),
				}),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "partial");
		if (result.status === "partial") assert.match(result.error, /head .* does not match pinned head/);
		assert.ok(!jj.calls.some((call) => call.startsWith("abandon:")));
	});

	it("stops when the merge commit is not on trunk after fetch", async () => {
		const jj = fakeJj({
			fetchStack: async () => [commit("aaa", "feat1")],
			isAncestor: async () => false,
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({ listOpenPrs: async () => openPrs() }),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "partial");
		if (result.status === "partial") {
			assert.match(result.error, /not an ancestor/);
			assert.deepEqual(result.remainingRefs, []);
		}
	});

	it("reports a branch deletion failure and continues", async () => {
		let stack = [commit("aaa", "feat1")];
		const jj = fakeJj({
			fetchStack: async () => stack,
			listLocalBookmarks: async () => stack.map((item) => ({ name: item.bookmarks[0], commitId: item.commitId })),
			abandonRange: async () => {
				stack = [];
			},
		});
		const result = await landStack(
			{ cwd: "/repo", top: "feat1", remote: "origin", readiness: "watch", method: "squash" },
			{
				run: async () => ({ kind: "ok", code: 0, stdout: ".\n", stderr: "" }),
				acquirePublicationLock: permissiveLock(),
				ui: ui(),
				jj,
				nativeStack: fakeNativeStack(),
				github: fakeGithub({
					listOpenPrs: async () => [openPrs()[0]],
					deleteRemoteBranch: async () => {
						throw new GitHubError("delete failed");
					},
				}),
				landFrontier: async () => ({ handled: true, outcome: landed(11, "aaa-commit") }),
			},
		);
		assert.equal(result.status, "completed");
		if (result.status === "completed") {
			assert.ok(result.warnings?.some((line) => /Failed to delete remote branch feat1/.test(line)));
			assert.equal(
				result.completedMutations.some((line) => /Failed to delete remote branch/.test(line)),
				false,
			);
		}
	});
});
