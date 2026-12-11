import GitCLIService, { NonFastForwardError } from "@bp/service/git/git-cli";
import { createGitFixture } from "../../support/git-fixture";
import path from "path";
import fs from "fs";

let git: GitCLIService;
let fixture: ReturnType<typeof createGitFixture>;
let cwd: string;
const currentBranch = "main";
const runGit = (...args: string[]) => fixture.run(cwd, ...args);
let restoreEnvironment: (() => void) | undefined;

beforeEach(() => {
  fixture = createGitFixture();
  cwd = fixture.cwd;
  // simple-git intentionally strips GIT_* variables from child processes. Give
  // those children an empty home/XDG config as well as isolating native commands.
  const keys = new Set([...Object.keys(process.env), ...Object.keys(fixture.env)]
    .filter(key => key.toUpperCase().startsWith("GIT_") || ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"].includes(key)));
  const previous = new Map([...keys].map(key => [key, process.env[key]]));
  const setEnv = (key: string, value: string | undefined) => {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };
  for (const key of keys) {
    setEnv(key, fixture.env[key]);
  }
  restoreEnvironment = () => {
    for (const [key, value] of previous) {
      setEnv(key, value);
    }
  };
  git = new GitCLIService("", { user: "user", email: "user@email.com" });
});

afterEach(() => {
  try {
    restoreEnvironment?.();
  } finally {
    fixture?.cleanup();
  }
});

describe("git cli service", () => {
  test("version", async () => {
    const result = await git.version(cwd);
    const actualVersion = runGit("version");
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
    const output = runGit("rev-parse", "--abbrev-ref", "HEAD");
    expect(output).toEqual("new-local-branch");
  });

  test("push local branch", async () => {
    const currentBranch = "new-local-branch";
    await git.createLocalBranch(cwd, currentBranch);
    const expressionToTest = "GIT_CHERRY_SHOULD_NOT_INCLUDE_THIS_MSG";
    // create file to push
    fs.writeFileSync(path.join(cwd, "test-push"), "testing git push");
  
    let unchanged = await git.pointToSameCommit(cwd, currentBranch, "main");
    expect(unchanged).toBe(true);

    // add and commit the file
    runGit("add", ".");
    runGit("commit", "-m", expressionToTest);
  
    unchanged = await git.pointToSameCommit(cwd, currentBranch, "main");
    expect(unchanged).toBe(false);

    await git.push(cwd, currentBranch, "origin", false);
  
    // use git cherry to verify this commit was pushed
    const output = runGit("cherry", "origin/" + currentBranch, currentBranch, "-v");
    expect(output.includes(expressionToTest)).toBe(false);

    unchanged = await git.pointToSameCommit(cwd, currentBranch, "origin/"+currentBranch);
    expect(unchanged).toBe(true);
  });

  test("push diverting local branch throws a dedicated error", async () => {
    runGit("switch", "sbranch");
    runGit("commit", "--amend", "-m", "bla");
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
    const post = runGit("rev-parse", "--abbrev-ref", "HEAD");
    expect(post).toEqual("tbranch");
  });

  test("discardChanges restores HEAD and removes staged, untracked, and ignored files", async () => {
    const folder = cwd;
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
  });

  test("add remote twice updates the url instead of throwing", async () => {
    await git.addRemote(cwd, "https://example.com/first/repo.git", "upstream");
    await expect(git.addRemote(cwd, "https://example.com/second/repo.git", "upstream")).resolves.not.toThrow();

    const remoteURL = runGit("remote", "get-url", "upstream");
    expect(remoteURL).toEqual("https://example.com/second/repo.git");
  });

  test("git clone set url with auth correctly for API token", async () => {
    const git2 = new GitCLIService("api-token", {
      user: "Backporting bot",
      email: "bot@example.com",
    });
    const cwd2 = path.join(fixture.root, "clone");

    try {
      await git2.clone(`file://${cwd}`, cwd2, "main");
      const remoteURL = fixture.run(cwd2, "remote", "get-url", "origin");

      expect(remoteURL).toContain("api-token");
      expect(remoteURL).not.toContain("Backporting bot");
    } finally {
      fs.rmSync(cwd2, { recursive: true, force: true });
    }
  });

  test("stageAndCommit commits changes and leaves HEAD unchanged when called again", async () => {
    const before = runGit("rev-parse", "HEAD");
    fs.writeFileSync(path.join(cwd, "generated.txt"), "post-command output");
    await git.stageAndCommit(cwd, "Post-command changes");
    const after = runGit("rev-parse", "HEAD");
    expect(after).not.toBe(before);
    expect(runGit("log", "-1", "--format=%s")).toBe("Post-command changes");
    expect(runGit("status", "--porcelain")).toBe("");
    await git.stageAndCommit(cwd, "Should not create an empty commit");
    expect(runGit("rev-parse", "HEAD")).toBe(after);
  });

  test("cherryPick applies a real commit and passes additional options", async () => {
    const sha = runGit("rev-parse", "sbranch");
    await git.cherryPick(cwd, sha, "recursive", "theirs", "-x");
    expect(fs.readFileSync(path.join(cwd, "sbranch.txt"), "utf8")).toBe("sbranch\n");
    expect(runGit("log", "-1", "--format=%B")).toContain(`cherry picked from commit ${sha}`);
    expect(await git.anyConflict(cwd)).toBe(false);
  });

  test("clone aborts a failed cherry-pick before reusing a repository", async () => {
    runGit("checkout", "-b", "conflict-source");
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "source change\n");
    runGit("add", ".");
    runGit("commit", "-m", "Source change");
    const sha = runGit("rev-parse", "HEAD");
    runGit("checkout", "main");
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "target change\n");
    runGit("add", ".");
    runGit("commit", "-m", "Target change");

    await expect(git.cherryPick(cwd, sha, "recursive", "patience", undefined)).rejects.toThrow("Showing git diff:");
    expect(await git.anyConflict(cwd)).toBe(true);
    await git.clone(fixture.origin, cwd, "main");
    expect(await git.anyConflict(cwd)).toBe(false);
    expect(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8")).toBe("target change\n");
    expect(runGit("status", "--porcelain")).toBe("");
  });

  test("cherryPick propagates errors without a working-tree diff", async () => {
    await expect(git.cherryPick(cwd, "does-not-exist", undefined, undefined, undefined)).rejects.toThrow();
    expect(runGit("status", "--porcelain")).toBe("");
  });
});
