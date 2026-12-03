import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bookmarkRevset, createJjAdapter, JjError, parseBookmarkLines, parseStackCommits } from "./jj.ts";

describe("jj adapters", () => {
	it("resolves remote names and URLs with jj, without ambient Git discovery", async () => {
		const signal = new AbortController().signal;
		const calls: string[][] = [];
		const adapter = createJjAdapter(async (argv, options) => {
			calls.push([...argv]);
			assert.deepEqual(argv, ["jj", "git", "remote", "list", "--no-pager", "--color=never"]);
			assert.equal(options.cwd, "/secondary");
			assert.equal(options.signal, signal);
			return {
				kind: "ok",
				code: 0,
				stderr: "",
				stdout:
					"origin git@github.com:acme/widgets.git\nupstream https://token@github.com:443/other/repo.git\nlocal /path with spaces/repo\n",
			};
		});
		const remotes = await adapter.listRemotes("/secondary", signal);
		assert.deepEqual(remotes[0], {
			name: "origin",
			url: "git@github.com:acme/widgets.git",
			redactedUrl: "git@github.com:acme/widgets.git",
			github: { owner: "acme", repo: "widgets" },
		});
		assert.equal(remotes[1].redactedUrl, "https://***@github.com:443/other/repo.git");
		assert.equal(remotes[2].url, "/path with spaces/repo");
		assert.equal(remotes[2].github, undefined);
		assert.deepEqual(await adapter.getRemote("/secondary", "origin", signal), remotes[0]);
		await assert.rejects(adapter.getRemote("/secondary", "missing", signal), /Available: origin, upstream, local/);
		assert.equal(calls.length, 3);
	});

	it("rejects malformed or duplicate remote rows without exposing URLs", async () => {
		for (const stdout of ["origin\n", "origin \n", "origin secret\norigin secret\n"]) {
			const adapter = createJjAdapter(async () => ({ kind: "ok", code: 0, stdout, stderr: "" }));
			await assert.rejects(adapter.listRemotes("."), (error: Error) => {
				assert.match(error.message, /remote/i);
				assert.doesNotMatch(error.message, /secret/);
				return true;
			});
		}
	});

	it("handles an empty remote list and failed remote probes", async () => {
		const empty = createJjAdapter(async () => ({ kind: "ok", code: 0, stdout: "", stderr: "" }));
		assert.deepEqual(await empty.listRemotes("."), []);
		await assert.rejects(empty.getRemote(".", "origin"), /Available: \(none\)/);
		const failed = createJjAdapter(async () => ({ kind: "timeout", message: "timed out", stdout: "", stderr: "" }));
		await assert.rejects(failed.listRemotes("."), /inconclusive|conclusive/);
	});

	it("parses JSON-encoded bookmark rows and rejects malformed or duplicate output", () => {
		assert.deepEqual(parseBookmarkLines('"feat1"\tabc\n"we\\"ird"\tdef\n"tab\\tname"\tghi\n'), [
			{ name: "feat1", commitId: "abc" },
			{ name: 'we"ird', commitId: "def" },
			{ name: "tab\tname", commitId: "ghi" },
		]);
		assert.throws(() => parseBookmarkLines('"feat1"'), /Malformed/);
		assert.throws(() => parseBookmarkLines("feat1\tabc\n"), /Malformed/);
		assert.throws(() => parseBookmarkLines('""\tabc\n'), /Malformed/);
		assert.throws(() => parseBookmarkLines("123\tabc\n"), /Malformed/);
		assert.throws(() => parseBookmarkLines('"feat1"\tabc\n"feat1"\tabc\n'), /Duplicate/);
	});

	it("validates stack JSON and keeps full ids", () => {
		const commits = parseStackCommits(
			'{"change_id":"abcdefghijklmnopqrstuvwxyz","commit_id":"0123456789abcdef0123456789abcdef01234567","subject":"feat","empty":false,"conflict":false,"divergent":false,"merge":false,"bookmarks":["feat1"],"remote_bookmarks":[],"parents":["trunk"]}',
		);
		assert.equal(commits[0].changeId.length, 26);
		assert.equal(commits[0].commitId.length, 40);
		assert.throws(() => parseStackCommits('{"change_id":"a"}'), /missing commit_id/);
	});

	it("quotes bookmark names as jj string literals in exact revsets and push patterns", async () => {
		const calls: string[][] = [];
		const adapter = createJjAdapter(async (argv) => {
			calls.push([...argv]);
			return { kind: "ok", code: 0, stdout: "", stderr: "" };
		});
		await adapter.rebaseStack(".", "feat|all()", "abc");
		await adapter.abandonRange(".", "abc", "feat|all()");
		await adapter.pushBookmark(".", "origin", 'we"ird');
		await adapter.pushBookmark(".", "origin", "feat|all()");
		await adapter.isAncestor(".", "deadbeef", "cafebabe");
		assert.equal(bookmarkRevset("back\\slash"), 'bookmarks(exact:"back\\\\slash")');
		assert.equal(bookmarkRevset("tab\tname"), 'bookmarks(exact:"tab\\tname")');
		// Defensive: Git ref names disallow control characters, but local jj bookmarks can contain them.
		assert.equal(bookmarkRevset("ctrl\x08\x1b"), 'bookmarks(exact:"ctrl\\x08\\x1b")');
		assert.deepEqual(calls, [
			["jj", "rebase", "-b", 'bookmarks(exact:"feat|all()")', "-o", "abc"],
			["jj", "abandon", '(abc)..bookmarks(exact:"feat|all()")'],
			["jj", "git", "push", "--remote", "origin", "--bookmark", 'exact:"we\\"ird"'],
			["jj", "git", "push", "--remote", "origin", "--bookmark", 'exact:"feat|all()"'],
			["jj", "log", "-r", "deadbeef & ::cafebabe", "--no-graph", "--no-pager", "-T", 'commit_id ++ "\\n"'],
		]);
	});

	it("checks a batch of Git commit ancestors with one jj query", async () => {
		const first = "1".repeat(40);
		const second = "2".repeat(40);
		const calls: string[][] = [];
		const adapter = createJjAdapter(async (argv) => {
			calls.push([...argv]);
			return { kind: "ok", code: 0, stdout: `${second}\n`, stderr: "" };
		});
		assert.deepEqual(await adapter.areAncestors(".", [first, second], "trunk()"), [false, true]);
		assert.deepEqual(calls, [
			["jj", "log", "-r", `(${first} | ${second}) & ::trunk()`, "--no-graph", "--no-pager", "-T", 'commit_id ++ "\\n"'],
		]);
	});

	it("rejects invalid and oversized ancestry batches before running jj", async () => {
		let calls = 0;
		const adapter = createJjAdapter(async () => {
			calls++;
			return { kind: "ok", code: 0, stdout: "", stderr: "" };
		});
		await assert.rejects(() => adapter.areAncestors(".", ["not-a-full-commit-id"], "trunk()"), /full Git commit IDs/);
		await assert.rejects(
			() =>
				adapter.areAncestors(
					".",
					Array.from({ length: 101 }, () => "1".repeat(40)),
					"trunk()",
				),
			/at most 100/,
		);
		assert.equal(calls, 0);
	});

	it("reads working-copy status and rejects malformed rows", async () => {
		const calls: string[][] = [];
		const byOutput = (stdout: string) =>
			createJjAdapter(async (argv) => {
				calls.push([...argv]);
				return { kind: "ok", code: 0, stdout, stderr: "" };
			}).workingCopyStatus(".");
		assert.deepEqual(await byOutput('abc123\ttrue\tfalse\t["parent"]\n'), {
			commitId: "abc123",
			empty: true,
			bookmarked: false,
			parentCommitIds: ["parent"],
		});
		assert.deepEqual(await byOutput('abc123\tfalse\ttrue\t["left","right"]\n'), {
			commitId: "abc123",
			empty: false,
			bookmarked: true,
			parentCommitIds: ["left", "right"],
		});
		assert.equal(await byOutput(""), undefined);
		assert.equal(await byOutput('abc123\tmaybe\tfalse\t["parent"]\n'), undefined);
		assert.equal(await byOutput("abc123\ttrue\tfalse\tnot-json\n"), undefined);
		assert.equal(await byOutput('a\ttrue\tfalse\t["p"]\nb\ttrue\tfalse\t["p"]\n'), undefined);
		const template = calls[0][calls[0].indexOf("-T") + 1];
		assert.match(template, /local_bookmarks\.len\(\) > 0/);
	});

	it("surfaces working-copy status command failures", async () => {
		const adapter = createJjAdapter(async () => ({
			kind: "nonzero",
			code: 1,
			stdout: "",
			stderr: "template error",
			message: "template error",
		}));
		await assert.rejects(() => adapter.workingCopyStatus("."), /template error/);
	});

	it("rebases the working copy onto a bounded commit id", async () => {
		const calls: string[][] = [];
		const adapter = createJjAdapter(async (argv) => {
			calls.push([...argv]);
			return { kind: "ok", code: 0, stdout: "", stderr: "" };
		});
		await adapter.rebaseWorkingCopy(".", "deadbeef");
		assert.deepEqual(calls, [["jj", "rebase", "-r", "@", "-d", "deadbeef"]]);
		await assert.rejects(() => adapter.rebaseWorkingCopy(".", "x".repeat(10_000)), /commit id/);
	});

	it("lists only the requested remote bookmarks with one exact pattern per name and unquotes JSON names", async () => {
		const calls: string[][] = [];
		const adapter = createJjAdapter(async (argv) => {
			calls.push([...argv]);
			return {
				kind: "ok",
				code: 0,
				stdout: '"feat1"\tabc\n"fe\\"at2"\tdef\n"unrelated"\t123\n',
				stderr: "",
			};
		});
		const rows = await adapter.listRemoteBookmarks(".", "origin", ["feat1", 'fe"at2']);
		assert.deepEqual(rows, [
			{ name: "feat1", commitId: "abc" },
			{ name: 'fe"at2', commitId: "def" },
		]);
		assert.equal(calls.length, 1);
		const argv = calls[0];
		const template = argv[argv.indexOf("-T") + 1];
		assert.deepEqual(argv, [
			"jj",
			"bookmark",
			"list",
			"--no-pager",
			"--remote",
			"origin",
			"-T",
			template,
			'exact:"feat1"',
			'exact:"fe\\"at2"',
		]);
		assert.match(template, /self\.remote\(\)/);
		assert.match(template, /json\(self\.name\(\)\)/);
	});

	it("does not run jj for an empty remote bookmark request", async () => {
		let calls = 0;
		const adapter = createJjAdapter(async () => {
			calls++;
			return { kind: "ok", code: 0, stdout: "", stderr: "" };
		});
		assert.deepEqual(await adapter.listRemoteBookmarks(".", "origin", []), []);
		assert.equal(calls, 0);
	});

	it("rejects invalid, duplicate, or too many remote bookmark names before running jj", async () => {
		let calls = 0;
		const adapter = createJjAdapter(async () => {
			calls++;
			return { kind: "ok", code: 0, stdout: "", stderr: "" };
		});
		await assert.rejects(() => adapter.listRemoteBookmarks(".", "origin", [""]), /Invalid bookmark/);
		await assert.rejects(() => adapter.listRemoteBookmarks(".", "origin", ["a\nb"]), /Invalid bookmark/);
		await assert.rejects(() => adapter.listRemoteBookmarks(".", "origin", ["a", "a"]), /Duplicate/);
		await assert.rejects(
			() =>
				adapter.listRemoteBookmarks(
					".",
					"origin",
					Array.from({ length: 51 }, (_, index) => `b${index}`),
				),
			/at most 50/,
		);
		assert.equal(calls, 0);
	});

	it("keeps the command label on inconclusive jj results", async () => {
		for (const kind of ["timeout", "cancelled", "uncertain"] as const) {
			const adapter = createJjAdapter(async () => ({
				kind,
				message: `Command ended: jj bookmark list`,
				stdout: "",
				stderr: "",
			}));
			await assert.rejects(
				() => adapter.listLocalBookmarks("."),
				(error: Error) => {
					assert.ok(error instanceof JjError);
					assert.equal(error.kind, "indeterminate");
					assert.match(error.message, new RegExp(`\\(${kind}\\): .*jj bookmark list`));
					return true;
				},
			);
		}
	});

	it("does not treat this repository's current trunk as a fixture", () => {
		const commits = parseStackCommits(
			'{"change_id":"aaa","commit_id":"111","subject":"feat","empty":false,"conflict":false,"divergent":false,"merge":false,"bookmarks":["feat1"],"remote_bookmarks":[],"parents":["independent-trunk"]}',
		);
		assert.equal(commits[0].parentCommitIds[0], "independent-trunk");
		assert.notEqual(commits[0].parentCommitIds[0], "c81cd2b3268964e1dd2767749ace32f6fa03837c");
	});
});
