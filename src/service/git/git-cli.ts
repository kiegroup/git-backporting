import LoggerService from "@bp/service/logger/logger-service";
import LoggerServiceFactory from "@bp/service/logger/logger-service-factory";
import { simpleGit, GitError, SimpleGit } from "simple-git";
import { execSync } from "child_process";
import fs from "fs";
import { LocalGit } from "@bp/service/configs/configs.types";

export class NonFastForwardError extends Error {
  constructor(public readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Command line git commands executor service
 */
export default class GitCLIService {

  private readonly logger: LoggerService;
  private readonly auth: string | undefined;
  private readonly gitData: LocalGit;

  constructor(auth: string | undefined, gitData: LocalGit) {
    this.logger = LoggerServiceFactory.getLogger();
    this.auth  = auth;
    this.gitData = gitData;
  }

  /**
   * Return a pre-configured SimpleGit instance able to execute commands from current
   * directory or the provided one
   * @param cwd [optional] current working directory
   * @returns {SimpleGit}
   */
  private git(cwd?: string): SimpleGit {
    const gitConfig = { ...(cwd ? { baseDir: cwd } : {})};
    return simpleGit(gitConfig).addConfig("user.name", this.gitData.user).addConfig("user.email", this.gitData.email);
  }

  /**
   * Update the provided remote URL by adding the auth token if not empty
   * @param remoteURL remote link, e.g., https://github.com/kiegroup/git-backporting-example.git
   */
  private remoteWithAuth(remoteURL: string): string {
    if (this.auth) {
      // Anything will work as a username.
      return remoteURL.replace("://", `://token:${this.auth}@`);
    }

    // return remote as it is
    return remoteURL;
  }

  /**
   * Return the git version
   * @returns {Promise<string | undefined>}
   */
  async version(cwd: string): Promise<string | undefined> {
    const rawOutput = await this.git(cwd).raw("version");
    const match = rawOutput.match(/(\d+\.\d+(\.\d+)?)/);
    return match ? match[1] : undefined;
  }

  /**
   * Clone a git repository
   * @param from url or path from which the repository should be cloned from
   * @param to location at which the repository should be cloned at
   * @param branch branch which should be cloned
   */
  async clone(from: string, to: string, branch: string): Promise<void> {
    this.logger.info(`Cloning repository ${from} to ${to}`);
    if (!fs.existsSync(to)) {
      await simpleGit().clone(this.remoteWithAuth(from), to, ["--quiet", "--filter=blob:none", "--shallow-submodules", "--no-tags", "--branch", branch]);
      return;
    }

    this.logger.info(`Folder ${to} already exist. Won't clone`);

    // ensure the working tree is properly reset - no stale changes
    // from previous (failed) backport
    const ongoingCherryPick = await this.anyConflict(to);
    if (ongoingCherryPick) {
      this.logger.warn("Found previously failed cherry-pick, aborting it");
      await this.git(to).raw(["cherry-pick", "--abort"]);
    }

    // checkout to the proper branch
    this.logger.info(`Checking out branch ${branch}`);
    await this.git(to).checkout(branch);
  }

  /**
   * Create a new branch starting from the current one and checkout in it
   * @param cwd repository in which createBranch should be performed
   * @param newBranch new branch name
   */
  async createLocalBranch(cwd: string, newBranch: string): Promise<void> {
    this.logger.info(`Creating branch ${newBranch}`);
    await this.git(cwd).checkoutLocalBranch(newBranch);
  }

  /**
   * Add a new remote to the current repository, or update its url if a remote
   * with the same name already exists, e.g., because the working folder is
   * reused across multiple backports
   * @param cwd repository in which addRemote should be performed
   * @param remote remote git link
   * @param remoteName [optional] name of the remote, by default 'fork' is used
   */
  async addRemote(cwd: string, remote: string, remoteName = "fork"): Promise<void> {
    this.logger.info(`Adding new remote ${remote}`);
    const existingRemotes = await this.git(cwd).getRemotes();
    if (existingRemotes.some(r => r.name === remoteName)) {
      await this.git(cwd).remote(["set-url", remoteName, this.remoteWithAuth(remote)]);
      return;
    }

    await this.git(cwd).addRemote(remoteName, this.remoteWithAuth(remote));
  }

  /**
   * Git fetch from a particular branch
   * @param cwd repository in which fetch should be performed
   * @param branch fetch from the given branch
   * @param remote [optional] the remote to fetch, by default origin
   */
  async fetch(cwd: string, branch: string, remote = "origin"): Promise<void> {
    this.logger.info(`Fetching ${remote} ${branch}`);
    await this.git(cwd).fetch(remote, branch, ["--quiet"]);
  }

  /**
   * Check if the remote branch contains commits without an equivalent in
   * the local branch (i.e. someone added some work to the remote branch)
   * @param cwd repository in which the local branch lives
   * @param branch branch name to search
   * @param remote remote name or URL
   */
  async hasRemoteOriginalWork(cwd: string, branch: string, remote = "origin"): Promise<boolean> {
    return this._isUpstreamMissingWork(
      cwd,
      `refs/heads/${branch}`,
      `refs/remotes/${remote}/${branch}`,
    );
  }

  /**
   * Check if the local branch contains commits without an equivalent in
   * the remote branch (i.e. some new work has been added to the local branch)
   * @param cwd repository in which the local branch lives
   * @param branch branch name to search
   * @param remote remote name or URL
   */
  async hasLocalOriginalWork(cwd: string, branch: string, remote = "origin"): Promise<boolean> {
    return this._isUpstreamMissingWork(
      cwd,
      `refs/remotes/${remote}/${branch}`,
      `refs/heads/${branch}`,
    );
  }

  /**
   * Check if `upstream` is missing work present in `head`.
   * @param cwd repository in which the local branch lives
   * @param upstream refspec to compare
   * @param head reference refspec
   */
  async _isUpstreamMissingWork(cwd: string, upstream: string, head: string): Promise<boolean> {
    const stdout = await this.git(cwd).raw(["cherry", upstream, head]);
    // prefix:
    // - means equivalent present in both refs
    // + means missing from upstream
    return stdout.split("\n").some(line => line.startsWith("+"));
  }

  /**
   * Get cherry-pick a specific sha
   * @param cwd repository in which the sha should be cherry picked to
   * @param sha commit sha
   */
  async cherryPick(cwd: string, sha: string, strategy = "recursive", strategyOption = "theirs", cherryPickOptions: string | undefined, emptyCommit = "stop"): Promise<void> {
    this.logger.info(`Cherry picking ${sha}`);

    let options = ["cherry-pick", "-m", "1", `--strategy=${strategy}`, `--strategy-option=${strategyOption}`, `--empty=${emptyCommit}`];
    if (cherryPickOptions !== undefined) {
      options = options.concat(cherryPickOptions.split(" "));
    }
    options.push(sha);
    this.logger.debug(`Cherry picking command git ${options}`);
    try {
      await this.git(cwd).raw(options);
    } catch(error) {
      const diff = await this.git(cwd).diff();
      if (diff) {
        throw new Error(`${error}\r\nShowing git diff:\r\n` + diff, { cause: error });
      }

      throw error;
    }
  }

  /**
   * Check whether there are some conflicts in the current working directory
   * which means there is an ongoing cherry-pick that did not complete successfully
   * @param cwd repository in which the check should be performed
   * @return true if there is some conflict, false otherwise
   */
  async anyConflict(cwd: string): Promise<boolean> {
    const status = await this.git(cwd).status();
    if (status.conflicted.length > 0) {
      this.logger.debug(`Found conflicts in branch ${status.current}`);
      return true;
    }
    return false;
  }

  /**
   * Push a branch to a remote
   * @param cwd repository in which the push should be performed
   * @param branch branch to be pushed
   * @param remote [optional] remote to which the branch should be pushed to, by default 'origin'
   */
  async push(cwd: string, branch: string, remote = "origin", force = false): Promise<void> {
    this.logger.info(`Pushing ${branch} to ${remote}`);

    const options = ["--quiet"];
    if (force) {
      options.push("--force-with-lease");
    }
    try {
      await this.git(cwd).push(remote, branch, options);
    } catch (err) {
      // hacky, but is there a better way to detect a non-fast-forward rejection?
      if (err instanceof GitError && err.message.includes("[rejected] (non-fast-forward)")) {
        throw new NonFastForwardError(err);
      }
      throw err;
    }
  }

  /**
  * pointToSameCommit checks if two refs point the same commit
  */
  async pointToSameCommit(cwd: string, refA: string, refB: string): Promise<boolean>{
    const shaA = await this.git(cwd).revparse(refA);
    const shaB = await this.git(cwd).revparse(refB);
    return shaA === shaB;
  }

  /**
   * Run an arbitrary shell command in the given working directory.
   * Throws if the command exits with a non-zero status.
   * @param cwd working directory
   * @param command shell command to execute
   */
  async runPostCommand(cwd: string, command: string): Promise<void> {
    this.logger.info(`Running post-command: ${command}`);
    try {
      const output = execSync(command, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        encoding: "utf-8",
      });
      if (output && output.trim().length > 0) {
        this.logger.info(`Post-command output:\n${output}`);
      }
    } catch (error) {
      throw new Error(`Post-command failed: ${error}`, { cause: error });
    }
  }

  /**
   * Stage all changes and create a commit if there are any modifications.
   * If there are no changes, this is a no-op.
   * @param cwd working directory
   * @param message commit message
   */
  async stageAndCommit(cwd: string, message: string): Promise<void> {
    const status = await this.git(cwd).status();
    const hasChanges = status.files.length > 0;
    if (!hasChanges) {
      this.logger.info("Post-command produced no changes, skipping commit");
      return;
    }

    this.logger.info(`Post-command produced changes, committing with message: ${message}`);
    await this.git(cwd).add("-A");
    await this.git(cwd).commit(message);
  }
}
