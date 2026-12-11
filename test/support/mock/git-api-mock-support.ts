import nock from "nock";

export interface GitApiFixtures {
  owner: string;
  repo: string;
  pullRequests: { number: number }[];
  commits: [number, nock.Body][];
  mergeCommits: [string, nock.Body][];
  newPullRequest: { number: number; html_url: string };
  notFound: number;
}

/** Register strict overrides first; defaults are reusable only until test cleanup. */
export const mockGitApi = (apiUrl: string, fixtures: GitApiFixtures, overrides?: (scope: nock.Scope) => void) => {
  const url = new URL(apiUrl);
  const prefix = url.pathname.replace(/\/$/, "");
  const expectations = nock(url.origin);
  overrides?.(expectations);
  const scope = nock(url.origin).persist();
  const repoPath = `${prefix}/repos/${fixtures.owner}/${fixtures.repo}`;

  for (const pr of fixtures.pullRequests) {
    scope.get(`${repoPath}/pulls/${pr.number}`).optionally().reply(200, pr);
  }
  for (const [number, commits] of fixtures.commits) {
    scope.get(`${repoPath}/pulls/${number}/commits`).query(true).optionally().reply(200, commits);
  }
  for (const [sha, commit] of fixtures.mergeCommits) {
    scope.get(`${repoPath}/git/commits/${sha}`).optionally().reply(200, commit);
  }
  scope.get(`${repoPath}/pulls/${fixtures.notFound}`).optionally().reply(404, { message: "Not found" });

  // Backports can target an overridden owner/repository. Restrict resource paths
  // and required payloads while allowing any destination repository on this API.
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const resource = (suffix: string) => new RegExp(`^${escapedPrefix}/repos/[^/]+/[^/]+/${suffix}$`);
  scope.post(resource("pulls"), body => typeof body.head === "string" && typeof body.base === "string" && typeof body.title === "string")
    .optionally().reply(201, fixtures.newPullRequest);
  scope.post(resource("pulls/\\d+/requested_reviewers"), body => Array.isArray(body.reviewers))
    .optionally().reply(201, {});
  scope.post(resource("issues/\\d+/assignees"), body => Array.isArray(body.assignees))
    .optionally().reply(201, {});
  scope.post(resource("issues/\\d+/labels"), body => Array.isArray(body.labels))
    .optionally().reply(200, {});
  scope.post(resource("issues/\\d+/comments"), body => typeof body.body === "string")
    .optionally().reply(201, {});
  scope.get(new RegExp(`^${repoPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/issues/\\d+/comments$`))
    .query(true).optionally().reply(200, []);
  return { defaults: scope, expectations };
};
