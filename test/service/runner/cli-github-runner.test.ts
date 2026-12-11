import ArgsParser from "@bp/service/args/args-parser";
import Runner from "@bp/service/runner/runner";
import GitCLIService from "@bp/service/git/git-cli";
import ScriptService from "@bp/service/script/script-service";
import GitHubClient from "@bp/service/git/github/github-client";
import CLIArgsParser from "@bp/service/args/cli/cli-args-parser";
import { addProcessArgs, createTestFile, removeTestFile, resetEnvTokens, resetProcessArgs } from "../../support/utils";
import { mockGitHubClient } from "../../support/mock/github-client-mock-support";
import { PullRequestExists } from "@bp/service/git/git-client";
import GitClientFactory from "@bp/service/git/git-client-factory";
import { BackportPullRequest, GitClientType } from "@bp/service/git/git.types";
import LoggerServiceFactory from "@bp/service/logger/logger-service-factory";
import { AuthTokenId } from "@bp/service/configs/configs.types";
import nock from "nock";

const GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT_PATHNAME = "./cli-github-runner-pr-merged-with-overrides.json";
const GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT = {
  "dryRun": false,
  "auth": "my-auth-token",
  "pullRequest": "https://github.com/owner/reponame/pull/2368",
  "targetBranch": "target",
  "gitUser": "Me",
  "gitEmail": "me@email.com",
  "title": "New Title",
  "body": "New Body",
  "bodyPrefix": "New Body Prefix - ",
  "bpBranchName": "bp_branch_name",
  "reviewers": [],
  "assignees": ["user3", "user4"],
  "inheritReviewers": false,
  "labels": ["cli github cherry pick :cherries:"],
  "inheritLabels": true,
};

jest.mock("@bp/service/git/git-cli");
jest.mock("@bp/service/script/script-service");

let parser: ArgsParser;
let runner: Runner;

beforeAll(() => {
  // create a temporary file
  createTestFile(GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT_PATHNAME, JSON.stringify(GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT));
});

afterAll(() => {
  // clean up all temporary files
  removeTestFile(GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT_PATHNAME);
});

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  GitClientFactory.reset();
  jest.spyOn(GitHubClient.prototype, "createPullRequest");
  jest.spyOn(GitHubClient.prototype, "createPullRequestComment");
  jest.spyOn(GitClientFactory, "getOrCreate");

  // reset process.env variables
  resetProcessArgs();

  // reset git env tokens
  resetEnvTokens();

  // mock octokit
  mockGitHubClient();

  // create CLI arguments parser
  parser = new CLIArgsParser();

  // create runner
  runner = new Runner(parser);
});

describe("cli runner", () => {

  test("continues the backport if checking previous failure comments is unavailable", async () => {
    // Replace the default comments response with a required HTTP failure.
    nock.cleanAll();
    mockGitHubClient(undefined, scope => {
      scope.get("/repos/owner/reponame/issues/2368/comments").query({ per_page: 100 })
        .reply(500, { message: "Comments unavailable" });
    });
    const warning = jest.spyOn(LoggerServiceFactory.getLogger(), "warn");
    addProcessArgs([
      "-tb", "target", "-pr", "https://github.com/owner/reponame/pull/2368",
      "--enable-err-notification",
    ]);

    await expect(runner.execute()).resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("Unable to fetch the comments"));
    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
  });

  test("reports success, failure, and skipped targets in the final report", async () => {
    const logger = LoggerServiceFactory.getLogger();
    const info = jest.spyOn(logger, "info");
    const backport = jest.spyOn(runner, "executeBackport")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("conflict | details\nnext line"))
      .mockResolvedValueOnce("skipped" as never);
    addProcessArgs(["-tb", "v1,v2,v3", "-pr", "https://github.com/owner/reponame/pull/2368"]);

    await expect(runner.execute()).rejects.toThrow("conflict");
    expect(info).toHaveBeenCalledWith(expect.stringContaining("v1             OK       -"));
    expect(info).toHaveBeenCalledWith(expect.stringContaining("v2             KO       Error: conflict | details\n                        next line"));
    expect(info).toHaveBeenCalledWith(expect.stringContaining("v3             SKIPPED  -"));
    backport.mockRestore();
    info.mockRestore();
  });

  test("reports created and existing pull request URLs to the summary on failure", async () => {
    const report = jest.fn();
    const summaryRunner = new Runner(parser, report);
    const create = jest.spyOn(GitHubClient.prototype, "createPullRequest")
      .mockResolvedValueOnce("https://github.com/owner/repo/pull/1")
      .mockRejectedValueOnce(new PullRequestExists("https://github.com/owner/repo/pull/2"))
      .mockRejectedValueOnce(new Error("conflict"));
    addProcessArgs(["-tb", "v1,v2,v3", "-pr", "https://github.com/owner/reponame/pull/2368"]);
    await expect(summaryRunner.execute()).rejects.toThrow("conflict");
    expect(report).toHaveBeenCalledWith([
      expect.objectContaining({ branch: "v1", result: "OK", url: "https://github.com/owner/repo/pull/1" }),
      expect.objectContaining({ branch: "v2", result: "OK", url: "https://github.com/owner/repo/pull/2" }),
      expect.objectContaining({ branch: "v3", result: "KO", error: "Error: conflict" }),
    ]);
    create.mockReset();
  });

  test("with dry run", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(0);
  });

  test("overriding author", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(0);
  });

  test("with relative folder", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "folder"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledTimes(0);
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledTimes(0);

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(0);
  });

  test("with absolute folder", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder"
    ]);

    await runner.execute();

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(0);
  });

  test("without dry run", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("without dry run using fork backport repo", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--bp-repo",
      "my-fork/reponame",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", "fork");

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        headRepo: {
          cloneUrl: "https://github.com/my-fork/reponame.git",
          owner: "my-fork",
          project: "reponame",
        },
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
  });

  test("without dry run using target backport repo", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--tb-repo",
      "target-org/reponame",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/target-org/reponame.git", cwd, "target");

    // the original repo is added as a remote and the commits to backport are fetched from it
    // by sha (not via pull/<N>/head), so merged/squashed PRs work without --no-squash
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledWith(cwd, "https://github.com/owner/reponame.git", "upstream");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", "upstream");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "target-org",
        repo: "reponame",
        cloneUrl: "https://github.com/target-org/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
  });

  test("using target backport repo with multiple commits fetches every sha", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632",
      "--tb-repo",
      "target-org/reponame",
      "--no-squash",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/target-org/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledWith(cwd, "https://github.com/owner/reponame.git", "upstream");

    // both commits of the pr must be fetched by sha from the original repo
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(2);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "0404fb922ab75c3a8aecad5c97d9af388df04695", "upstream");
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "11da4e38aa3e577ffde6d546f1c52e53b04d3151", "upstream");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(2);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "0404fb922ab75c3a8aecad5c97d9af388df04695", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenLastCalledWith(cwd, "11da4e38aa3e577ffde6d546f1c52e53b04d3151", undefined, undefined, undefined, "drop");

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith(expect.objectContaining({
      owner: "target-org",
      repo: "reponame",
      cloneUrl: "https://github.com/target-org/reponame.git",
      base: "target",
    }));
  });

  test("same owner", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(0);

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/8632\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(0);
  });

  test("closed and not merged pull request", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/6666"
    ]);

    await expect(() => runner.execute()).rejects.toThrow("Provided pull request is closed and not merged");
  });

  test("open pull request simple", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/4444"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-9174896");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/4444/head:pr/4444");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "91748965051fae1330ad58d15cf694e103267c87", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-9174896", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-9174896",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/4444\r\n\r\nPlease review and merge",
        reviewers: ["gh-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("open pull request with --auto-no-squash", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/4444",
      "--auto-no-squash",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/4444/head:pr/4444");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(2);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "0404fb922ab75c3a8aecad5c97d9af388df04695", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenLastCalledWith(cwd, "11da4e38aa3e577ffde6d546f1c52e53b04d3151", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
	owner: "owner",
	repo: "reponame",
	cloneUrl: "https://github.com/owner/reponame.git",
	head: "bp-target-0404fb9-11da4e3",
	base: "target",
	title: "[target] PR Title",
	body: "**Backport:** https://github.com/owner/reponame/pull/4444\r\n\r\nPlease review and merge",
	reviewers: ["gh-user"],
	assignees: [],
	labels: [],
	comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("override backporting pr data", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--title",
      "New Title",
      "--body",
      "New Body",
      "--body-prefix",
      "New Body Prefix\\r\\n\\r\\n",
      "--bp-branch-name",
      "bp_branch_name",
      "--reviewers",
      "user1,user2",
      "--assignees",
      "user3,user4",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp_branch_name");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp_branch_name", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp_branch_name",
        base: "target",
        title: "New Title",
        body: "New Body Prefix\r\n\r\nNew Body",
        reviewers: ["user1", "user2"],
        assignees: ["user3", "user4"],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("set empty reviewers", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--title",
      "New Title",
      "--body",
      "New Body",
      "--body-prefix",
      "New Body Prefix - ",
      "--bp-branch-name",
      "bp_branch_name",
      "--no-inherit-reviewers",
      "--assignees",
      "user3,user4",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp_branch_name");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp_branch_name", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp_branch_name",
        base: "target",
        title: "New Title",
        body: "New Body Prefix - New Body",
        reviewers: [],
        assignees: ["user3", "user4"],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("set custom labels with inheritance", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--labels",
      "cherry-pick :cherries:, backport prod",
      "--inherit-labels",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: ["cherry-pick :cherries:", "backport prod"],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("set custom labels without inheritance", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--labels",
      "first-label, second-label ",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: ["first-label", "second-label"],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("using config file with overrides", async () => {
    addProcessArgs([
      "--config-file",
      GITHUB_MERGED_PR_W_OVERRIDES_CONFIG_FILE_CONTENT_PATHNAME,
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, "my-auth-token", "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp_branch_name");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp_branch_name", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp_branch_name",
        base: "target",
        title: "New Title",
        body: "New Body Prefix - New Body",
        reviewers: [],
        assignees: ["user3", "user4"],
        labels: ["cli github cherry pick :cherries:", "backport prod"],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  // to check: https://github.com/kiegroup/git-backporting/issues/52
  test("using github api url instead of html one", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://api.github.com/repos/owner/reponame/pulls/2368"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("multiple commits pr", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632",
      "--no-squash",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(0);

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(2);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "0404fb922ab75c3a8aecad5c97d9af388df04695", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenLastCalledWith(cwd, "11da4e38aa3e577ffde6d546f1c52e53b04d3151", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-0404fb9-11da4e3",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/8632\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("too long bp branch name", async () => {
    // 260 chars
    const tooLongBranchName = "too-long-branch-name".repeat(13);

    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--bp-branch-name",
      tooLongBranchName,
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    const truncatedBranch = tooLongBranchName.slice(0, 250);

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, truncatedBranch);

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, truncatedBranch, undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: truncatedBranch,
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("multiple commits pr with different strategy", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632",
      "--no-squash",
      "--strategy",
      "ort",
      "--strategy-option",
      "find-renames",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(0);

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(2);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "0404fb922ab75c3a8aecad5c97d9af388df04695", "ort", "find-renames", undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenLastCalledWith(cwd, "11da4e38aa3e577ffde6d546f1c52e53b04d3151", "ort", "find-renames", undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-0404fb9-11da4e3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-0404fb9-11da4e3",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/8632\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("additional pr comments", async () => {
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632",
      "--comments",
      "first comment; second comment",
      "--body",
      "New body"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "target");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-target-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(0);

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-target-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-target-28f63db",
        base: "target",
        title: "[target] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/8632\r\n\r\nNew body",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: ["first comment", "second comment"],
      }
    );
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(1);
  });

  test("with multiple target branches", async () => {
    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder"
    ]);

    await runner.execute();

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v3");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-v1-28f63db");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-v2-28f63db");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "bp-v3-28f63db");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v1-28f63db", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v2-28f63db", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v3-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-v1-28f63db",
        base: "v1",
        title: "[v1] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-v2-28f63db",
        base: "v2",
        title: "[v2] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "bp-v3-28f63db",
        base: "v3",
        title: "[v3] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(3);
  });

  test("with multiple target branches using target backport repo", async () => {
    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--tb-repo",
      "target-org/reponame",
      "-f",
      "/tmp/folder"
    ]);

    await runner.execute();

    const cwd = "/tmp/folder";

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/target-org/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/target-org/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/target-org/reponame.git", cwd, "v3");

    // the "upstream" remote (pointing back at the original pr's repo) must be (re)added on every
    // iteration since the working folder is reused across target branches
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.addRemote).toHaveBeenCalledWith(cwd, "https://github.com/owner/reponame.git", "upstream");

    // the commit to backport is fetched by sha from the original repo (once per target branch)
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", "upstream");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v1-28f63db", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v2-28f63db", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "bp-v3-28f63db", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith(expect.objectContaining({
      owner: "target-org",
      repo: "reponame",
      cloneUrl: "https://github.com/target-org/reponame.git",
      base: "v1",
    }));
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith(expect.objectContaining({
      owner: "target-org",
      repo: "reponame",
      cloneUrl: "https://github.com/target-org/reponame.git",
      base: "v2",
    }));
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith(expect.objectContaining({
      owner: "target-org",
      repo: "reponame",
      cloneUrl: "https://github.com/target-org/reponame.git",
      base: "v3",
    }));
  });

  test("with multiple target branches and multiple bp names", async () => {
    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder",
      "--bp-branch-name",
      "custom1, custom1, custom2, custom3",
    ]);

    await runner.execute();

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v3");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom1");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom2");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom1", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom2", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom1",
        base: "v1",
        title: "[v1] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom2",
        base: "v2",
        title: "[v2] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom3",
        base: "v3",
        title: "[v3] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveReturnedTimes(3);
  });

  test("with multiple target branches and one failure", async () => {
    const createPullRequestSpy = jest.spyOn(GitHubClient.prototype, "createPullRequest").mockImplementation((_backport: BackportPullRequest) => {
      throw new Error("Mocked error");
    });

    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder",
      "--bp-branch-name",
      "custom-failure-head",
    ]);

    await expect(() => runner.execute()).rejects.toThrow("Failure occurred during one of the backports: [Error: Mocked error ; Error: Mocked error ; Error: Mocked error]");

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v3");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v1");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v2");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v1", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v2", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v1",
        base: "v1",
        title: "[v1] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v2",
        base: "v2",
        title: "[v2] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v3",
        base: "v3",
        title: "[v3] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toThrow();
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(0);

    createPullRequestSpy.mockReset();
  });

  test("auth using GITHUB_TOKEN takes precedence over GIT_TOKEN env variable", async () => {
    process.env[AuthTokenId.GIT_TOKEN] = "mygittoken";
    process.env[AuthTokenId.GITHUB_TOKEN] = "mygithubtoken";
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632"
    ]);

    await runner.execute();

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, "mygithubtoken", "https://api.github.com");

    // Not interested in all subsequent calls, already tested in other test cases
  });

  test("auth arg takes precedence over GITHUB_TOKEN", async () => {
    process.env[AuthTokenId.GITHUB_TOKEN] = "mygithubtoken";
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632",
      "-a",
      "mytoken"
    ]);

    await runner.execute();

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, "mytoken", "https://api.github.com");

    // Not interested in all subsequent calls, already tested in other test cases
  });

  test("ignore env variables related to other git platforms", async () => {
    process.env[AuthTokenId.GITLAB_TOKEN] = "mygitlabtoken";
    process.env[AuthTokenId.CODEBERG_TOKEN] = "mycodebergtoken";
    addProcessArgs([
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/8632"
    ]);

    await runner.execute();

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    // Not interested in all subsequent calls, already tested in other test cases
  });

  test("extract target branch from label", async () => {
    addProcessArgs([
      "--target-branch-pattern",
      "^backport (?<target>([^ ]+))$",
      "-pr",
      "https://github.com/owner/reponame/pull/2368"
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "prod");
  });

  test("with multiple target branches, one failure and error notification enabled", async () => {
    const createPullRequestSpy = jest.spyOn(GitHubClient.prototype, "createPullRequest").mockImplementation((backport: BackportPullRequest) => {
      throw new Error(`Mocked error: ${backport.base}`);
    });

    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder",
      "--bp-branch-name",
      "custom-failure-head",
      "--enable-err-notification",
    ]);

    await expect(() => runner.execute()).rejects.toThrow("Failure occurred during one of the backports: [Error: Mocked error: v1 ; Error: Mocked error: v2 ; Error: Mocked error: v3]");

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v3");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v1");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v2");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");
    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(cwd, "28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", undefined, undefined, undefined, "drop");

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v1", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v2", undefined);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(cwd, "custom-failure-head-v3", undefined);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v1",
        base: "v1",
        title: "[v1] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v2",
        base: "v2",
        title: "[v2] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledWith({
        owner: "owner",
        repo: "reponame",
        cloneUrl: "https://github.com/owner/reponame.git",
        head: "custom-failure-head-v3",
        base: "v3",
        title: "[v3] PR Title",
        body: "**Backport:** https://github.com/owner/reponame/pull/2368\r\n\r\nPlease review and merge",
        reviewers: ["gh-user", "that-s-a-user"],
        assignees: [],
        labels: [],
        comments: [],
    });
    expect(GitHubClient.prototype.createPullRequest).toThrow();
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(3);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledWith("https://api.github.com/repos/owner/reponame/pulls/2368", `The backport to ${"`v1`"} failed. Check the latest run for more details.

Reconstruction of the attempted steps (beware that escaping may be missing):
${"```sh"}
git fetch origin v1
git switch -c custom-failure-head-v1 origin/v1
git fetch origin pull/2368/head:pr/2368
git cherry-pick -m 1 --strategy=recursive --strategy-option=theirs --empty=drop 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc
# check if there is anything to push
git push origin custom-failure-head-v1
# the step below failed
# github.createPullRequest
${"```"}

The backport to ${"`v1`"} will not be retried until this comment is deleted.

<!-- git-backporting: backport to v1 failed -->`);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledWith("https://api.github.com/repos/owner/reponame/pulls/2368", `The backport to ${"`v2`"} failed. Check the latest run for more details.

Reconstruction of the attempted steps (beware that escaping may be missing):
${"```sh"}
git fetch origin v2
git switch -c custom-failure-head-v2 origin/v2
git fetch origin pull/2368/head:pr/2368
git cherry-pick -m 1 --strategy=recursive --strategy-option=theirs --empty=drop 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc
# check if there is anything to push
git push origin custom-failure-head-v2
# the step below failed
# github.createPullRequest
${"```"}

The backport to ${"`v2`"} will not be retried until this comment is deleted.

<!-- git-backporting: backport to v2 failed -->`);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledWith("https://api.github.com/repos/owner/reponame/pulls/2368", `The backport to ${"`v3`"} failed. Check the latest run for more details.

Reconstruction of the attempted steps (beware that escaping may be missing):
${"```sh"}
git fetch origin v3
git switch -c custom-failure-head-v3 origin/v3
git fetch origin pull/2368/head:pr/2368
git cherry-pick -m 1 --strategy=recursive --strategy-option=theirs --empty=drop 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc
# check if there is anything to push
git push origin custom-failure-head-v3
# the step below failed
# github.createPullRequest
${"```"}

The backport to ${"`v3`"} will not be retried until this comment is deleted.

<!-- git-backporting: backport to v3 failed -->`);

    createPullRequestSpy.mockReset();
  });

  test("skip target branch whose backport already failed and was reported", async () => {
    const info = jest.spyOn(LoggerServiceFactory.getLogger(), "info");
    const getCommentsSpy = jest.spyOn(GitHubClient.prototype, "getLatestPullRequestComments").mockResolvedValue([
      "just an unrelated comment",
      "The backport to `v2` failed. Check the latest run for more details.\n\n<!-- git-backporting: backport to v2 failed -->",
    ]);
    const createPullRequestSpy = jest.spyOn(GitHubClient.prototype, "createPullRequest").mockImplementation((backport: BackportPullRequest) => {
      throw new Error(`Mocked error: ${backport.base}`);
    });

    addProcessArgs([
      "-tb",
      "v1, v2",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder",
      "--bp-branch-name",
      "custom-failure-head",
      "--enable-err-notification",
    ]);

    // only v1 is attempted, hence only its failure is reported
    await expect(() => runner.execute()).rejects.toThrow("Failure occurred during one of the backports: [Error: Mocked error: v1]");

    expect(info).toHaveBeenCalledWith(expect.stringContaining("v1             KO       Error: Mocked error: v1"));
    expect(info).toHaveBeenCalledWith(expect.stringContaining("v2             SKIPPED  -"));
    info.mockRestore();
    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", "/tmp/folder", "v1");

    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/reponame/pulls/2368",
      expect.stringContaining("<!-- git-backporting: backport to v1 failed -->")
    );

    createPullRequestSpy.mockReset();
    getCommentsSpy.mockRestore();
  });

  test("with some failures and dry run enabled", async () => {
    const cherryPickSpy = jest.spyOn(GitCLIService.prototype, "cherryPick").mockImplementation((cwd: string, sha: string) => {
      throw new Error(`Forced error: ${sha}`);
    });

    addProcessArgs([
      "-tb",
      "v1, v2, v3",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "-f",
      "/tmp/folder",
      "--bp-branch-name",
      "custom-failure-head",
      "--enable-err-notification",
      "--dry-run",
    ]);

    await expect(() => runner.execute()).rejects.toThrow("Failure occurred during one of the backports: [Error: Forced error: 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc ; Error: Forced error: 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc ; Error: Forced error: 28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc]");

    const cwd = "/tmp/folder";

    expect(GitClientFactory.getOrCreate).toHaveBeenCalledTimes(1);
    expect(GitClientFactory.getOrCreate).toHaveBeenCalledWith(GitClientType.GITHUB, undefined, "https://api.github.com");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v1");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v2");
    expect(GitCLIService.prototype.clone).toHaveBeenCalledWith("https://github.com/owner/reponame.git", cwd, "v3");

    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v1");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v2");
    expect(GitCLIService.prototype.createLocalBranch).toHaveBeenCalledWith(cwd, "custom-failure-head-v3");

    expect(GitCLIService.prototype.fetch).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.fetch).toHaveBeenCalledWith(cwd, "pull/2368/head:pr/2368");

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(3);
    expect(GitCLIService.prototype.cherryPick).toThrow();

    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(0);

    expect(GitHubClient.prototype.createPullRequest).toHaveBeenCalledTimes(0);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(0);

    cherryPickSpy.mockReset();
  });

  test("without post-command, runScript is not called", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368"
    ]);

    await runner.execute();

    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(0);
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledTimes(0);
  });

  test("with post-command", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--post-command",
      "go mod tidy",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledTimes(1);
    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(1);
    expect(ScriptService.prototype.runScript).toHaveBeenCalledWith(cwd, "go mod tidy");
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledWith(cwd, "fixup: post-backport adjustments");
  });

  test("with post-command and custom commit message", async () => {
    addProcessArgs([
      "-d",
      "-tb",
      "target",
      "-pr",
      "https://github.com/owner/reponame/pull/2368",
      "--post-command",
      "go mod tidy",
      "--post-command-commit-message",
      "fixup: tidy go modules",
    ]);

    await runner.execute();

    const cwd = process.cwd() + "/bp";

    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(1);
    expect(ScriptService.prototype.runScript).toHaveBeenCalledWith(cwd, "go mod tidy");
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledWith(cwd, "fixup: tidy go modules");
  });

  test("post-command runs after all cherry-picks and before commit and push", async () => {
    addProcessArgs([
      "-tb", "target",
      "-pr", "https://github.com/owner/reponame/pull/8632",
      "--no-squash",
      "--post-command", "go mod tidy",
    ]);

    await runner.execute();

    const cherryPick = jest.mocked(GitCLIService.prototype.cherryPick);
    const runScript = jest.mocked(ScriptService.prototype.runScript);
    const stageAndCommit = jest.mocked(GitCLIService.prototype.stageAndCommit);
    const pointToSameCommit = jest.mocked(GitCLIService.prototype.pointToSameCommit);
    const push = jest.mocked(GitCLIService.prototype.push);
    expect(cherryPick).toHaveBeenCalledTimes(2);
    expect(runScript).toHaveBeenCalledTimes(1);
    expect(stageAndCommit).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(pointToSameCommit).toHaveBeenCalledTimes(1);
    expect(cherryPick.mock.invocationCallOrder[1]).toBeLessThan(pointToSameCommit.mock.invocationCallOrder[0]);
    expect(pointToSameCommit.mock.invocationCallOrder[0]).toBeLessThan(runScript.mock.invocationCallOrder[0]);
    expect(runScript.mock.invocationCallOrder[0]).toBeLessThan(stageAndCommit.mock.invocationCallOrder[0]);
    expect(stageAndCommit.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0]);
    expect(GitCLIService.prototype.discardChanges).not.toHaveBeenCalled();
  });

  test("already-applied cherry-picks skip the post-command and commit and push", async () => {
    jest.mocked(GitCLIService.prototype.pointToSameCommit).mockResolvedValueOnce(true);
    addProcessArgs([
      "-tb", "target",
      "-pr", "https://github.com/owner/reponame/pull/2368",
      "--post-command", "go mod tidy",
    ]);

    await runner.execute();

    expect(GitCLIService.prototype.cherryPick).toHaveBeenCalledWith(
      process.cwd() + "/bp", expect.any(String), undefined, undefined, undefined, "drop"
    );
    expect(ScriptService.prototype.runScript).not.toHaveBeenCalled();
    expect(GitCLIService.prototype.stageAndCommit).not.toHaveBeenCalled();
    expect(GitCLIService.prototype.discardChanges).not.toHaveBeenCalled();
    expect(GitCLIService.prototype.push).not.toHaveBeenCalled();
    expect(GitHubClient.prototype.createPullRequest).not.toHaveBeenCalled();
  });

  test("a failed post-command is cleaned up before the next target starts", async () => {
    jest.mocked(ScriptService.prototype.runScript).mockRejectedValueOnce(new Error("Script failed"));
    addProcessArgs([
      "-tb", "v1, v2",
      "-pr", "https://github.com/owner/reponame/pull/2368",
      "--post-command", "go mod tidy",
    ]);

    await expect(runner.execute()).rejects.toThrow("Script failed");

    const runScript = jest.mocked(ScriptService.prototype.runScript);
    const discardChanges = jest.mocked(GitCLIService.prototype.discardChanges);
    const clone = jest.mocked(GitCLIService.prototype.clone);
    expect(runScript).toHaveBeenCalledTimes(2);
    expect(discardChanges).toHaveBeenCalledTimes(1);
    expect(discardChanges.mock.invocationCallOrder[0]).toBeGreaterThan(runScript.mock.invocationCallOrder[0]);
    expect(discardChanges.mock.invocationCallOrder[0]).toBeLessThan(clone.mock.invocationCallOrder[1]);
    expect(GitCLIService.prototype.stageAndCommit).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).toHaveBeenCalledWith(process.cwd() + "/bp", "bp-v2-28f63db", undefined);
  });

  test.each([false, true])("cleanup failure stops the remaining targets even if notification fails (%j)", async notificationFails => {
    jest.mocked(ScriptService.prototype.runScript).mockRejectedValueOnce(new Error("Script failed"));
    jest.mocked(GitCLIService.prototype.discardChanges).mockRejectedValueOnce(new Error("Reset failed"));
    if (notificationFails) {
      jest.mocked(GitHubClient.prototype.createPullRequestComment).mockRejectedValueOnce(new Error("Notification failed"));
    }
    addProcessArgs([
      "-tb", "v1, v2",
      "-pr", "https://github.com/owner/reponame/pull/2368",
      "--post-command", "go mod tidy",
    ]);

    if (notificationFails) {
      addProcessArgs(["--enable-err-notification"]);
    }

    await expect(runner.execute()).rejects.toThrow("Post-command failed: Error: Script failed; cleanup failed: Error: Reset failed");

    expect(GitCLIService.prototype.clone).toHaveBeenCalledTimes(1);
    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.discardChanges).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.stageAndCommit).not.toHaveBeenCalled();
    expect(GitCLIService.prototype.push).not.toHaveBeenCalled();
  });

  test("a failed post-command commit also discards the pending changes", async () => {
    jest.mocked(GitCLIService.prototype.stageAndCommit).mockRejectedValueOnce(new Error("Commit failed"));
    addProcessArgs([
      "-tb", "target",
      "-pr", "https://github.com/owner/reponame/pull/2368",
      "--post-command", "go mod tidy",
    ]);

    await expect(runner.execute()).rejects.toThrow("Commit failed");

    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.discardChanges).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.push).not.toHaveBeenCalled();
  });

  test("script failure stops commit and push and reconstructs the command without rerunning it", async () => {
    jest.mocked(ScriptService.prototype.runScript).mockRejectedValueOnce(new Error("Script failed"));
    addProcessArgs([
      "-tb", "target",
      "-pr", "https://github.com/owner/reponame/pull/2368",
      "--post-command", "go mod tidy",
      "--enable-err-notification",
    ]);

    await expect(runner.execute()).rejects.toThrow("Script failed");

    expect(ScriptService.prototype.runScript).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.discardChanges).toHaveBeenCalledTimes(1);
    expect(GitCLIService.prototype.discardChanges).toHaveBeenCalledWith(process.cwd() + "/bp");
    expect(GitCLIService.prototype.stageAndCommit).not.toHaveBeenCalled();
    expect(GitCLIService.prototype.push).not.toHaveBeenCalled();
    expect(GitHubClient.prototype.createPullRequest).not.toHaveBeenCalled();
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledTimes(1);
    expect(GitHubClient.prototype.createPullRequestComment).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/reponame/pulls/2368",
      expect.stringContaining("# the step below failed\ngo mod tidy\ngit add -A && git diff --cached --quiet || git commit -m \"fixup: post-backport adjustments\"")
    );
  });
});
