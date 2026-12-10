import assert from "node:assert/strict";
import { test, before, beforeEach } from "node:test";
import type { Octokit } from "@octokit/rest";

// lib/github.ts reads GITHUB_OWNER when it loads, so set it first and import afterwards.
process.env.GITHUB_OWNER = "o";
let gh: typeof import("../lib/github");
before(async () => { gh = await import("../lib/github"); });

const err = (status: number, message: string) => Object.assign(new Error(message), { status });

// A tiny fake of the parts of Octokit that lib/github.ts uses.
function fake(opts: { empty?: boolean; updateRefFailures?: Error[] } = {}) {
  const calls: string[] = [];
  let empty = opts.empty ?? false;
  const failures = [...(opts.updateRefFailures ?? [])];
  const o = {
    repos: {
      get: async () => ({ data: { default_branch: "main" } }),
      createOrUpdateFileContents: async (p: { path: string; content: string }) => {
        calls.push(`contents:${p.path}:${p.content}`);
        empty = false;
        return { data: { commit: { sha: "c-first" } } };
      },
      listCommits: async () => {
        if (empty) throw err(409, "Git Repository is empty.");
        return { data: [{ sha: "abc", commit: { author: { date: "2026-01-01", name: "x" }, message: "m" } }] };
      },
    },
    git: {
      getRef: async () => {
        calls.push("getRef");
        if (empty) throw err(409, "Git Repository is empty.");
        return { data: { object: { sha: "head1" } } };
      },
      getCommit: async () => ({ data: { tree: { sha: "tree1" } } }),
      createBlob: async (p: { content: string }) => ({ data: { sha: `blob-${p.content}` } }),
      createTree: async () => ({ data: { sha: "tree2" } }),
      createCommit: async () => ({ data: { sha: "c-new" } }),
      updateRef: async () => {
        calls.push("updateRef");
        const f = failures.shift();
        if (f) throw f;
        return {};
      },
      createRef: async (p: { ref: string }) => { calls.push(`createRef:${p.ref}`); return {}; },
      getTree: async () => {
        if (empty) throw err(409, "Git Repository is empty.");
        return { data: { tree: [], sha: "tree1abcdef0123", truncated: false } };
      },
    },
  };
  gh.__setOctokit(() => o as unknown as Octokit);
  return calls;
}

const file = (path: string, content: string) => ({ path, content, encoding: "utf-8" as const });

beforeEach(() => gh?.__setOctokit(null));

test("checkPath explains why a path is rejected", () => {
  assert.throws(() => gh.checkPath(".github/workflows/ci.yml"), /deploy-\*\.yml.*deploy-ci\.yml/s);
  assert.throws(() => gh.checkPath("/etc/passwd"), /relative to the repo root/);
  assert.throws(() => gh.checkPath("a/../b"), /"\.\." is not allowed/);
  assert.throws(() => gh.checkPath(".git/config"), /\.git\/ is not writable/);
  assert.throws(() => gh.checkPath(""), /empty path/);
  gh.checkPath(".github/workflows/deploy-ci.yml");
  gh.checkPath(".github/workflows/deploy.yml");
  gh.checkPath(".gitignore");
});

test("commit on a normal repo uses the git data flow", async () => {
  const calls = fake();
  const sha = await gh.commitFiles("o/r", "main", "msg", [file("a.txt", "x")]);
  assert.equal(sha, "c-new");
  assert.deepEqual(calls, ["getRef", "updateRef"]);
});

test("empty repo: a single file is created through the Contents API", async () => {
  const calls = fake({ empty: true });
  const sha = await gh.commitFiles("o/r", "main", "first", [file("README.md", "hi")]);
  assert.equal(sha, "c-first");
  assert.deepEqual(calls, ["getRef", `contents:README.md:${Buffer.from("hi").toString("base64")}`]);
});

test("empty repo: the remaining files follow in a second commit", async () => {
  const calls = fake({ empty: true });
  const sha = await gh.commitFiles("o/r", "main", "first", [file("README.md", "hi"), file("a.txt", "x")]);
  assert.equal(sha, "c-new");
  assert.equal(calls[1].startsWith("contents:README.md"), true);
  assert.deepEqual(calls.slice(2), ["getRef", "updateRef"]);
});

test("empty repo: base64 content is passed through and another branch is created", async () => {
  const calls = fake({ empty: true });
  await gh.commitFiles("o/r", "dev", "first", [{ path: "b.bin", content: "AAEC", encoding: "base64" }]);
  assert.equal(calls[1], "contents:b.bin:AAEC");
  assert.ok(calls.includes("createRef:refs/heads/dev"));
});

test("empty repo: deleting, editing and branching give clear errors", async () => {
  fake({ empty: true });
  await assert.rejects(gh.commitFiles("o/r", "main", "m", [], ["x"]), /nothing to delete/);
  await assert.rejects(gh.editFile("o/r", "main", "a.txt", [{ old_str: "a", new_str: "b" }], "m"), /no file to edit.*commit_files/s);
  await assert.rejects(gh.createBranch("o/r", "dev"), /Nothing to branch from.*commit_files/s);
  await assert.rejects(gh.listFiles("o/r"), /Nothing to list.*commit_files/s);
  assert.equal(await gh.listCommits("o/r"), "No commits");
});

test("a transient 'Object does not exist' on the ref update is retried", async () => {
  const calls = fake({ updateRefFailures: [err(422, "Object does not exist")] });
  const sha = await gh.commitFiles("o/r", "main", "m", [file("a.txt", "x")]);
  assert.equal(sha, "c-new");
  assert.equal(calls.filter(c => c === "updateRef").length, 2);
});

test("a moved branch is not retried", async () => {
  const calls = fake({ updateRefFailures: [err(422, "Update is not a fast forward")] });
  await assert.rejects(gh.commitFiles("o/r", "main", "m", [file("a.txt", "x")]), /fast forward/);
  assert.equal(calls.filter(c => c === "updateRef").length, 1);
});
