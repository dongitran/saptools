// cspell:words openpgp
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import {
  autoResolveIncomingConflict,
  captureConflict,
  isEmptyCherryPickMessage,
  listUnmergedFiles,
} from "../../src/git-conflicts.js";
import { GitCommandError, runGit } from "../../src/git.js";

const execFileAsync = promisify(execFile);
const EXCERPT_MAX_CHARS = 4000;

async function git(cwd: string, args: readonly string[]): Promise<void> {
  await execFileAsync("git", [...args], { cwd });
}

async function configureCleanRepo(repo: string): Promise<void> {
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test User"]);
  await writeFile(join(repo, "app.txt"), "value=base\n", "utf8");
  await git(repo, ["add", "app.txt"]);
  await git(repo, ["commit", "-m", "base"]);
}

async function initCleanRepo(rootPrefix: string): Promise<{ readonly root: string; readonly repo: string }> {
  const root = await mkdtemp(join(tmpdir(), rootPrefix));
  const repo = join(root, "repo");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await configureCleanRepo(repo);
  return { root, repo };
}

function numberedLines(prefix: string, count: number): string {
  return `${Array.from({ length: count }, (_entry, index) => `${prefix}-${index.toString().padStart(3, "0")}`).join("\n")}\n`;
}

function wideLines(prefix: string, count: number, width: number): string {
  return `${Array.from({ length: count }, (_entry, index) => `${prefix}-${index.toString()}-`.padEnd(width, "x")).join("\n")}\n`;
}

async function createIncomingConflict(
  repo: string,
  incoming: string,
  destination: string,
): Promise<string> {
  await git(repo, ["checkout", "-b", "source"]);
  await writeFile(join(repo, "app.txt"), incoming, "utf8");
  await git(repo, ["commit", "-am", "incoming"]);
  const incomingSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
  await git(repo, ["checkout", "main"]);
  await writeFile(join(repo, "app.txt"), destination, "utf8");
  await git(repo, ["commit", "-am", "destination"]);
  await expect(runGit(["cherry-pick", incomingSha], { cwd: repo })).rejects.toThrow();
  return incomingSha;
}

// Force a signing failure through command-scoped config: it overrides any global gpg.format (for example ssh)
// and writes nothing to a repository config, even when GIT_DIR is exported by a surrounding hook.
const FAILING_SIGNATURE_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "commit.gpgSign",
  GIT_CONFIG_VALUE_0: "true",
  GIT_CONFIG_KEY_1: "gpg.format",
  GIT_CONFIG_VALUE_1: "openpgp",
  GIT_CONFIG_KEY_2: "gpg.program",
  GIT_CONFIG_VALUE_2: "false",
};

describe("Git conflict helpers", () => {
  it("classifies only empty cherry-pick messages as skippable", () => {
    expect(isEmptyCherryPickMessage("The previous cherry-pick is now empty")).toBe(true);
    expect(isEmptyCherryPickMessage("nothing to commit, working tree clean")).toBe(true);
    expect(isEmptyCherryPickMessage("commit abc is a merge but no -m option was given")).toBe(false);
  });

  it("rejects incoming conflict resolution when the repo has no unmerged files", async () => {
    const { root, repo } = await initCleanRepo("gitport-no-conflict-");
    try {
      await expect(listUnmergedFiles(repo)).resolves.toEqual([]);
      await expect(
        autoResolveIncomingConflict(repo, {
          commitSha: "abc",
          commitTitle: "no conflict",
          secrets: [],
        }),
      ).rejects.toThrow(/no unmerged files/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("captures destination-side code and resolves with incoming", async () => {
    const { root, repo } = await initCleanRepo("gitport-conflict-");
    try {
      await git(repo, ["checkout", "-b", "source"]);
      await writeFile(join(repo, "app.txt"), "value=incoming\n", "utf8");
      await git(repo, ["commit", "-am", "incoming"]);
      const incomingSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "app.txt"), "value=old-destination\n", "utf8");
      await git(repo, ["commit", "-am", "destination"]);

      await expect(runGit(["cherry-pick", incomingSha], { cwd: repo })).rejects.toThrow();
      const conflict = await autoResolveIncomingConflict(repo, {
        commitSha: incomingSha,
        commitTitle: "incoming",
        secrets: [],
      });

      expect(conflict.files[0]?.oursExcerpt).toContain("old-destination");
      expect(conflict.files[0]?.theirsExcerpt).toContain("incoming");
      await expect(readFile(join(repo, "app.txt"), "utf8")).resolves.toBe("value=incoming\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves incoming delete conflicts by removing the destination file", async () => {
    const { root, repo } = await initCleanRepo("gitport-delete-conflict-");
    try {
      await git(repo, ["checkout", "-b", "source"]);
      await git(repo, ["rm", "app.txt"]);
      await git(repo, ["commit", "-m", "delete incoming"]);
      const incomingSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "app.txt"), "value=old-destination\n", "utf8");
      await git(repo, ["commit", "-am", "destination customization"]);

      await expect(runGit(["cherry-pick", incomingSha], { cwd: repo })).rejects.toThrow();
      const conflict = await autoResolveIncomingConflict(repo, {
        commitSha: incomingSha,
        commitTitle: "delete incoming",
        secrets: [],
      });

      expect(conflict.files[0]?.oursExcerpt).toContain("old-destination");
      expect(conflict.files[0]?.theirsExcerpt).toBe("(missing)");
      await expect(readFile(join(repo, "app.txt"), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("limits captured conflict excerpts to a bounded size", async () => {
    const { root, repo } = await initCleanRepo("gitport-conflict-excerpt-");
    try {
      await git(repo, ["checkout", "-b", "source"]);
      await writeFile(join(repo, "app.txt"), numberedLines("incoming", 100), "utf8");
      await git(repo, ["commit", "-am", "long incoming"]);
      const incomingSha = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "app.txt"), numberedLines("destination", 100), "utf8");
      await git(repo, ["commit", "-am", "long destination"]);

      await expect(runGit(["cherry-pick", incomingSha], { cwd: repo })).rejects.toThrow();
      const conflict = await captureConflict(repo, {
        commitSha: incomingSha,
        commitTitle: "long incoming",
      });

      expect(conflict.files[0]?.oursExcerpt).toContain("destination-079");
      expect(conflict.files[0]?.oursExcerpt).not.toContain("destination-080");
      expect(conflict.files[0]?.oursExcerpt).toContain("... [truncated]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cuts conflict excerpts at the character budget when a few lines are very wide", async () => {
    const { root, repo } = await initCleanRepo("gitport-conflict-wide-");
    try {
      const destination = wideLines("destination", 10, 600);
      const incoming = wideLines("incoming", 10, 600);
      const incomingSha = await createIncomingConflict(repo, incoming, destination);

      const conflict = await captureConflict(repo, { commitSha: incomingSha, commitTitle: "wide incoming" });

      expect(conflict.files).toHaveLength(1);
      expect(conflict.files[0]?.oursExcerpt).toBe(
        `${destination.slice(0, EXCERPT_MAX_CHARS)}\n... [truncated]`,
      );
      expect(conflict.files[0]?.theirsExcerpt).toBe(
        `${incoming.slice(0, EXCERPT_MAX_CHARS)}\n... [truncated]`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("propagates a failed cherry-pick --continue instead of skipping the commit", async () => {
    const { root, repo } = await initCleanRepo("gitport-conflict-continue-");
    try {
      const incomingSha = await createIncomingConflict(repo, "value=incoming\n", "value=old-destination\n");
      const headBefore = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();

      const resolution = autoResolveIncomingConflict(repo, {
        commitSha: incomingSha,
        commitTitle: "incoming",
        env: FAILING_SIGNATURE_ENV,
        secrets: [],
      });

      await expect(resolution).rejects.toBeInstanceOf(GitCommandError);
      await expect(resolution).rejects.toThrow(
        /git cherry-pick --continue failed: .*gpg failed to sign the data/s,
      );
      const headAfter = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      expect(headAfter).toBe(headBefore);
      const pickInProgress = await execFileAsync("git", ["rev-parse", "--verify", "CHERRY_PICK_HEAD"], { cwd: repo });
      expect(pickInProgress.stdout.trim()).toBe(incomingSha);
      await expect(readFile(join(repo, "app.txt"), "utf8")).resolves.toBe("value=incoming\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
