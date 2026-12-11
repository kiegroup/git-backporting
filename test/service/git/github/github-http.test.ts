import nock from "nock";
import GitHubClient from "@bp/service/git/github/github-client";
import { BackportPullRequest, GitClientType } from "@bp/service/git/git.types";
import { PullRequestExists } from "@bp/service/git/git-client";
import { MERGED_PR_FIXTURE } from "../../../support/mock/github-data";
import { mockGitHubClient } from "../../../support/mock/github-client-mock-support";
import LoggerServiceFactory from "@bp/service/logger/logger-service-factory";

const backport: BackportPullRequest = {
  owner: "owner", repo: "repo", cloneUrl: "https://github.com/owner/repo.git",
  head: "backport", base: "release", title: "Backport", body: "Description",
  reviewers: [], assignees: [], labels: [], comments: [],
};

test("clients keep independent API hosts and authentication tokens", async () => {
  const first = new GitHubClient("first-token", "https://github.example/api/v3");
  const second = new GitHubClient("second-token", "https://forgejo.example/api/v1", GitClientType.FORGEJO);
  for (const [origin, prefix, token] of [
    ["https://github.example", "/api/v3", "first-token"],
    ["https://forgejo.example", "/api/v1", "second-token"],
  ]) {
    nock(origin, { reqheaders: { authorization: `token ${token}` } })
      .get(`${prefix}/repos/owner/repo/pulls/1`).reply(200, MERGED_PR_FIXTURE);
  }
  expect((await first.getPullRequest("owner", "repo", 1, true)).title).toBe("PR Title");
  expect((await second.getPullRequest("owner", "repo", 1, true)).title).toBe("PR Title");
});

test("custom expectations returned by a fixture retain strict request counts", async () => {
  const scope = mockGitHubClient("https://api.example/api/v3");
  scope.get("/api/v3/repos/owner/repo/pulls/1").twice().reply(200, MERGED_PR_FIXTURE);
  const client = new GitHubClient(undefined, "https://api.example/api/v3");
  expect((await client.getPullRequest("owner", "repo", 1, true)).title).toBe("PR Title");
  expect(scope.isDone()).toBe(false);
  expect((await client.getPullRequest("owner", "repo", 1, true)).title).toBe("PR Title");
  expect(scope.isDone()).toBe(true);
});

test.each([
  [undefined, 422],
  [GitClientType.FORGEJO, 409],
])("finds the existing pull request after an HTTP conflict (%s)", async (forge, status) => {
  const client = new GitHubClient("token", "https://api.example/api/v1", forge);
  const url = "https://example/owner/repo/pull/42";
  nock("https://api.example")
    .post("/api/v1/repos/owner/repo/pulls", {
      head: "backport", base: "release", title: "Backport", body: "Description", maintainer_can_modify: true,
    }).reply(status, { message: "Already exists" })
    .get("/api/v1/repos/owner/repo/pulls")
    .query({ state: "open", per_page: 1, head: "backport", base: "release" })
    .reply(200, [{ html_url: url }]);
  const result = client.createPullRequest(backport);
  await expect(result).rejects.toBeInstanceOf(PullRequestExists);
  await expect(result).rejects.toMatchObject({ url });
});

test("fetches the latest two comment pages using the Link header", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  nock("https://api.example")
    .get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100 })
    .reply(200, [{ body: "old" }], { link: "<https://api.example/api/v1/repos/owner/repo/issues/1/comments?per_page=100&page=3>; rel=\"last\"" })
    .get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100, page: 2 })
    .reply(200, [{ body: "recent" }])
    .get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100, page: 3 })
    .reply(200, [{ body: "latest" }, {}]);
  await expect(client.getLatestPullRequestComments("https://example/owner/repo/pull/1"))
    .resolves.toEqual(["recent", "latest", ""]);
});

test("a one-shot fixture override falls back to reusable default responses", async () => {
  mockGitHubClient("https://api.example/api/v3", scope => {
    scope.get("/api/v3/repos/owner/reponame/pulls/2368")
      .reply(200, { ...MERGED_PR_FIXTURE, title: "Overridden title" });
  });
  const client = new GitHubClient(undefined, "https://api.example/api/v3");
  expect((await client.getPullRequest("owner", "reponame", 2368, true)).title).toBe("Overridden title");
  for (let request = 0; request < 2; request++) {
    expect((await client.getPullRequest("owner", "reponame", 2368, true)).title).toBe("PR Title");
  }
});

test("a fresh fixture does not retain another test's overrides", async () => {
  mockGitHubClient("https://api.example/api/v3");
  const client = new GitHubClient(undefined, "https://api.example/api/v3");
  expect((await client.getPullRequest("owner", "reponame", 2368, true)).title).toBe("PR Title");
});

test("returns the created cross-repository PR even when metadata updates fail", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  const url = "https://example/owner/repo/pull/42";
  const log = jest.spyOn(LoggerServiceFactory.getLogger(), "error");
  nock("https://api.example")
    .post("/api/v1/repos/owner/repo/pulls", {
      head: "fork:backport", head_repo: "fork-repo", base: "release",
      title: "Backport", body: "Description", maintainer_can_modify: true,
    }).reply(201, { number: 42, html_url: url })
    .post("/api/v1/repos/owner/repo/issues/42/labels", { labels: ["backport"] }).reply(500)
    .post("/api/v1/repos/owner/repo/pulls/42/requested_reviewers", { reviewers: ["reviewer"] }).reply(500)
    .post("/api/v1/repos/owner/repo/issues/42/assignees", { assignees: ["assignee"] }).reply(500)
    .post("/api/v1/repos/owner/repo/issues/42/comments", { body: "Please review" }).reply(500);
  try {
    await expect(client.createPullRequest({
      ...backport,
      headRepo: { owner: "fork", project: "fork-repo", cloneUrl: "https://example/fork/fork-repo.git" },
      labels: ["backport"], reviewers: ["reviewer"], assignees: ["assignee"], comments: ["Please review"],
    })).resolves.toBe(url);
    for (const operation of ["setting labels", "requesting reviewers", "setting assignees", "posting comment"]) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`Error ${operation}:`));
    }
  } finally {
    log.mockRestore();
  }
});

test("propagates a validation error when there is no existing matching PR", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  nock("https://api.example")
    .post("/api/v1/repos/owner/repo/pulls").reply(422, { message: "Validation failed" })
    .get("/api/v1/repos/owner/repo/pulls")
    .query({ state: "open", per_page: 1, head: "backport", base: "release" }).reply(200, []);
  await expect(client.createPullRequest(backport)).rejects.toMatchObject({ status: 422 });
});

test("includes the PR number and original cause when fetching commits fails", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  nock("https://api.example")
    .get("/api/v1/repos/owner/repo/pulls/1").reply(200, MERGED_PR_FIXTURE)
    .get("/api/v1/repos/owner/repo/pulls/1/commits").reply(500, { message: "Unavailable" });
  await expect(client.getPullRequest("owner", "repo", 1, false)).rejects.toMatchObject({
    message: "Failed to retrieve commits for pull request n. 1",
    cause: expect.objectContaining({ status: 500 }),
  });
});

test.each([
  { total: 150, last: 2, expected: ["first", "last"] },
  { total: 250, last: 3, expected: ["middle", "last"] },
])("infers comment pagination from a total count of $total", async ({ total, last, expected }) => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  const scope = nock("https://api.example")
    .get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100 })
    .reply(200, [{ body: "first" }], { "x-total-count": String(total) });
  if (last > 2) {
    scope.get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100, page: last - 1 })
      .reply(200, [{ body: "middle" }]);
  }
  scope.get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100, page: last })
    .reply(200, [{ body: "last" }]);
  await expect(client.getLatestPullRequestComments("https://example/owner/repo/pull/1"))
    .resolves.toEqual(expected);
});

test("accepts a Forgejo response containing all comments despite the total count header", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1", GitClientType.FORGEJO);
  nock("https://api.example")
    .get("/api/v1/repos/owner/repo/issues/1/comments").query({ per_page: 100 })
    .reply(200, [{ body: "one" }, { body: "two" }], { "x-total-count": "2" });
  await expect(client.getLatestPullRequestComments("https://example/owner/repo/pull/1"))
    .resolves.toEqual(["one", "two"]);
});

test("returns the URL of a newly created pull request comment", async () => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  const url = "https://api.example/api/v1/repos/owner/repo/issues/comments/42";
  nock("https://api.example")
    .post("/api/v1/repos/owner/repo/issues/1/comments", { body: "Backport failed" })
    .reply(201, { url });
  await expect(client.createPullRequestComment("https://example/owner/repo/pull/1", "Backport failed"))
    .resolves.toBe(url);
});

test.each([
  { status: 500, body: { message: "Unavailable" } },
  { status: 201, body: "" },
])("logs comment creation failures without masking the original backport error ($status)", async ({ status, body }) => {
  const client = new GitHubClient(undefined, "https://api.example/api/v1");
  const log = jest.spyOn(LoggerServiceFactory.getLogger(), "error");
  nock("https://api.example")
    .post("/api/v1/repos/owner/repo/issues/1/comments", { body: "Backport failed" }).reply(status, body);
  try {
    await expect(client.createPullRequestComment("https://example/owner/repo/pull/1", "Backport failed"))
      .resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Error creating comment on pull request"));
  } finally {
    log.mockRestore();
  }
});
