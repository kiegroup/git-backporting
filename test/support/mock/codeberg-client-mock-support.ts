import nock from "nock";
import { mockGitApi } from "./git-api-mock-support";
import { CB_TARGET_OWNER, CB_REPO, CB_MERGED_PR_FIXTURE, CB_OPEN_PR_FIXTURE, CB_NOT_MERGED_PR_FIXTURE, CB_NOT_FOUND_PR_NUMBER, CB_MULT_COMMITS_PR_FIXTURE, CB_MULT_COMMITS_PR_COMMITS, CB_NEW_PR_URL, CB_NEW_PR_NUMBER, CODEBERG_GET_COMMIT, CB_FORGEJO_OWNER, CB_FORGEJO_REPO, CB_FORGEJO_PR_NUMBER, CB_FORGEJO_MERGE_COMMIT_SHA, CB_FORGEJO_REBASE_MERGED_PR_FIXTURE, CB_FORGEJO_GET_MERGE_COMMIT, CB_FORGEJO_PR_COMMITS } from "./codeberg-data";

export const mockCodebergClient = (apiUrl = "https://codeberg.org/api/v1", overrides?: (scope: nock.Scope) => void): nock.Scope => {
  const { defaults: scope, expectations } = mockGitApi(apiUrl, {
    owner: CB_TARGET_OWNER,
    repo: CB_REPO,
    pullRequests: [CB_MERGED_PR_FIXTURE, CB_MULT_COMMITS_PR_FIXTURE, CB_OPEN_PR_FIXTURE, CB_NOT_MERGED_PR_FIXTURE],
    commits: [CB_MERGED_PR_FIXTURE, CB_MULT_COMMITS_PR_FIXTURE, CB_OPEN_PR_FIXTURE]
      .map(pr => [pr.number, CB_MULT_COMMITS_PR_COMMITS]),
    mergeCommits: [["28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", CODEBERG_GET_COMMIT]],
    newPullRequest: { number: CB_NEW_PR_NUMBER, html_url: CB_NEW_PR_URL },
    notFound: CB_NOT_FOUND_PR_NUMBER,
  }, overrides);
  const prefix = new URL(apiUrl).pathname.replace(/\/$/, "");
  const repoPath = `${prefix}/repos/${CB_FORGEJO_OWNER}/${CB_FORGEJO_REPO}`;
  scope.get(`${repoPath}/pulls/${CB_FORGEJO_PR_NUMBER}`).optionally().reply(200, CB_FORGEJO_REBASE_MERGED_PR_FIXTURE)
    .get(`${repoPath}/pulls/${CB_FORGEJO_PR_NUMBER}/commits`).query(true).optionally().reply(200, CB_FORGEJO_PR_COMMITS)
    .get(`${repoPath}/git/commits/${CB_FORGEJO_MERGE_COMMIT_SHA}`).optionally().reply(200, CB_FORGEJO_GET_MERGE_COMMIT);
  return expectations;
};
