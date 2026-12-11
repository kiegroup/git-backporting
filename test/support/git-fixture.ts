import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

/** Real repositories with local remotes, independent of user signing/hooks/config. */
export const createGitFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "backport-git-"));
  const cwd = path.join(root, "work");
  const origin = path.join(root, "origin.git");
  const hooks = path.join(root, "hooks");
  const home = path.join(root, "home");
  fs.mkdirSync(cwd);
  fs.mkdirSync(hooks);
  fs.mkdirSync(home);
  const env = { ...process.env };
  // Git hooks export repository/index variables. Never let them redirect fixture
  // mutations to the invoking checkout, or inject config into fixture commands.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
  });
  const run = (directory: string, ...args: string[]): string => execFileSync("git", [
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${hooks}`, ...args,
  ], {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  }).trim();
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });

  try {
    run(root, "init", "--bare", "--initial-branch=main", origin);
    run(cwd, "init", "--initial-branch=main");
    run(cwd, "config", "user.name", "Test");
    run(cwd, "config", "user.email", "test@example.com");
    run(cwd, "config", "commit.gpgsign", "false");
    run(cwd, "config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "initial\n");
    run(cwd, "add", ".");
    run(cwd, "commit", "-m", "Initial state");
    run(cwd, "remote", "add", "origin", origin);
    run(cwd, "push", "-u", "origin", "main");
    for (const branch of ["sbranch", "tbranch"]) {
      run(cwd, "checkout", "-b", branch, "main");
      fs.writeFileSync(path.join(cwd, `${branch}.txt`), `${branch}\n`);
      run(cwd, "add", ".");
      run(cwd, "commit", "-m", `Changes on ${branch}`);
      run(cwd, "push", "-u", "origin", branch);
    }
    run(cwd, "checkout", "main");
    run(cwd, "branch", "lbranch");
    return { root, cwd, origin, env, run, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
};
