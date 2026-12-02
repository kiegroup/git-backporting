import GitCLIService, { NonFastForwardError } from "@bp/service/git/git-cli";
import { FileState, GitActionTypes, MockGithub } from "@kie/mock-github";
import { spawnSync } from "child_process";
import { assert } from "console";
import path from "path";
import fs from "fs";
import os from "os";

let git: GitCLIService;
let cwd: string;
let currentBranch: string;
let pushedBranches: string[];
let localBranches: string[];
let files: FileState[];

const mockGithub = new MockGithub(
  {
    repo: {
      repoA: {
        pushedBranches: ["sbranch", "tbranch"],
        localBranches: ["lbranch"],
        currentBranch: "main",
        history: [
          {
            action: GitActionTypes.PUSH,
            branch: "main",
          },
          {
            action: GitActionTypes.PUSH,
            branch: "sbranch",
          },
          {
            action: GitActionTypes.PUSH,
            branch: "tbranch",
          },
        ],
      },
    },
  },
  path.join(__dirname, "setup-cli")
);

beforeAll(async () => {
  //setup
  await mockGithub.setup();
  cwd = mockGithub.repo.getPath("repoA")!;
  currentBranch = mockGithub.repo.getBranchState("repoA")!.currentBranch;
  pushedBranches = mockGithub.repo.getBranchState("repoA")!.pushedBranches;
  localBranches = mockGithub.repo.getBranchState("repoA")!.localBranches;
  files = (await mockGithub.repo.getFileSystemState("repoA"))!;

  //make sure the setup is correct to run this test suite
  assert(
    pushedBranches.length > 1,
    "your configuration must have a repository with pushed branches other than main"
  );
  assert(
    localBranches.length > 0,
    "your configuration must have a repository with local branches i.e. not pushed branches"
  );
  assert(
    files.length > 0,
    "your configuration needs at least 1 file committed to some branch which is not the current branch"
  );
});

afterAll(async () => {
  await mockGithub.teardown();
});

beforeEach(() => {
  // create a fresh instance of git before each test
  git = new GitCLIService("", {
    user: "user",
    email: "user@email.com"
  });
});

describe("git cli service", () => {
  test("version", async () => {
    const result = await git.version(cwd);
    const actualVersion = spawnSync("git", ["version"]).stdout.toString();
    const match = actualVersion.match(/(\d+\.\d+(\.\d+)?)/);
    if (match) {
      expect(result).toEqual(match[1]);
    } else {
      expect(result).toBe(undefined);
    }
  });

  test("fetch", async () => {
    await expect(git.fetch(cwd, currentBranch)).resolves.not.toThrow();
  });

  test("local branch", async () => {
    await expect(git.createLocalBranch(cwd, "new-local-branch")).resolves.not.toThrow();

    // use rev-parse to double check the current branch is the new one
    const output = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd }).stdout.toString().trim();
    expect(output).toEqual("new-local-branch");
    currentBranch = "new-local-branch";
  });

  test("push local branch", async () => {
    const expressionToTest = "GIT_CHERRY_SHOULD_NOT_INCLUDE_THIS_MSG";
    // create file to push
    fs.writeFileSync(path.join(cwd, "test-push"), "testing git push");
  
    let unchanged = await git.pointToSameCommit(cwd, currentBranch, "main");
    expect(unchanged).toBe(true);

    // add and commit the file
    spawnSync("git", ["add", "."], { cwd });
    spawnSync("git", ["commit", "-m", expressionToTest], { cwd });
  
    unchanged = await git.pointToSameCommit(cwd, currentBranch, "main");
    expect(unchanged).toBe(false);

    await git.push(cwd, currentBranch, "origin", false);
  
    // use git cherry to verify this commit was pushed
    const output = spawnSync("git", ["cherry", "-v"], { cwd }).stdout.toString();
    expect(output.includes(expressionToTest)).toBe(false);

    unchanged = await git.pointToSameCommit(cwd, currentBranch, "origin/"+currentBranch);
    expect(unchanged).toBe(true);
  });

  test("push diverting local branch throws a dedicated error", async () => {
    spawnSync("git", ["switch", "sbranch"], { cwd });
    spawnSync("git", ["commit","--amend", "-m", "bla"], { cwd });
    await expect(git.push(cwd, "sbranch", "origin", false)).rejects.toBeInstanceOf(NonFastForwardError);
    const remoteOriginal = await git.hasRemoteOriginalWork(cwd, "sbranch", "origin");
    expect(remoteOriginal).toBe(false);
    const localOriginal = await git.hasLocalOriginalWork(cwd, "sbranch", "origin");
    expect(localOriginal).toBe(false);
    // force push now succeeds
    await git.push(cwd, "sbranch", "origin", true);
  });

  test("git clone on already created repo", async () => {
    await git.clone("remote", cwd, "tbranch");
    
    // use rev-parse to double check the current branch is the expected one
    const post = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd }).stdout.toString().trim();
    expect(post).toEqual("tbranch");
  });

  test("discardChanges restores HEAD and removes staged, untracked, and ignored files", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "backport-cleanup-"));
    const runGit = (...args: string[]): string => {
      const result = spawnSync("git", args, { cwd: folder, encoding: "utf-8" });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    try {
      runGit("init");
      runGit("config", "user.name", "Test");
      runGit("config", "user.email", "test@example.com");
      fs.writeFileSync(path.join(folder, "tracked.txt"), "original");
      fs.writeFileSync(path.join(folder, "deleted.txt"), "keep");
      fs.writeFileSync(path.join(folder, ".gitignore"), "ignored/\n");
      runGit("add", "tracked.txt", "deleted.txt", ".gitignore");
      runGit("-c", "commit.gpgsign=false", "commit", "-m", "Initial state");
      const head = runGit("rev-parse", "HEAD");

      fs.writeFileSync(path.join(folder, "tracked.txt"), "staged");
      fs.writeFileSync(path.join(folder, "staged.txt"), "new");
      runGit("add", "tracked.txt", "staged.txt");
      fs.writeFileSync(path.join(folder, "tracked.txt"), "unstaged");
      fs.unlinkSync(path.join(folder, "deleted.txt"));
      for (const name of ["untracked", "ignored"]) {
        fs.mkdirSync(path.join(folder, name));
        fs.writeFileSync(path.join(folder, name, "artifact"), "generated");
      }

      await git.discardChanges(folder);

      expect(runGit("status", "--porcelain", "--ignored")).toBe("");
      expect(runGit("rev-parse", "HEAD")).toBe(head);
      expect(fs.readFileSync(path.join(folder, "tracked.txt"), "utf-8")).toBe("original");
      expect(fs.readFileSync(path.join(folder, "deleted.txt"), "utf-8")).toBe("keep");
      for (const name of ["staged.txt", "untracked", "ignored"]) {
        expect(fs.existsSync(path.join(folder, name))).toBe(false);
      }
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  test("add remote twice updates the url instead of throwing", async () => {
    await git.addRemote(cwd, "https://example.com/first/repo.git", "upstream");
    await expect(git.addRemote(cwd, "https://example.com/second/repo.git", "upstream")).resolves.not.toThrow();

    const remoteURL = spawnSync("git", ["remote", "get-url", "upstream"], { cwd }).stdout.toString().trim();
    expect(remoteURL).toEqual("https://example.com/second/repo.git");
  });

  test("git clone set url with auth correctly for API token", async () => {
    const git2 = new GitCLIService("api-token", {
      user: "Backporting bot",
      email: "bot@example.com",
    });
    const cwd2 = `${__dirname}/test-api-token`;

    try {
      await git2.clone(`file://${cwd}`, cwd2, "main");
      const remoteURL = spawnSync("git", ["remote", "get-url", "origin"], { cwd: cwd2 }).stdout.toString().trim();

      expect(remoteURL).toContain("api-token");
      expect(remoteURL).not.toContain("Backporting bot");
    } finally {
      fs.rmSync(cwd2, { recursive: true, force: true });
    }
  });
});
