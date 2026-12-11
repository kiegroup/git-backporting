import nock from "nock";
import { mockGitApi } from "./git-api-mock-support";
import { TARGET_OWNER, REPO, MERGED_PR_FIXTURE, OPEN_PR_FIXTURE, NOT_MERGED_PR_FIXTURE, NOT_FOUND_PR_NUMBER, MULT_COMMITS_PR_FIXTURE, MULT_COMMITS_PR_COMMITS, NEW_PR_URL, NEW_PR_NUMBER, GITHUB_GET_COMMIT, REBASE_MERGED_PR_FIXTURE, GITHUB_GET_COMMIT_REBASE } from "./github-data";

export const mockGitHubClient = (apiUrl = "https://api.github.com", overrides?: (scope: nock.Scope) => void): nock.Scope => mockGitApi(apiUrl, {
  owner: TARGET_OWNER,
  repo: REPO,
  pullRequests: [MERGED_PR_FIXTURE, MULT_COMMITS_PR_FIXTURE, OPEN_PR_FIXTURE, NOT_MERGED_PR_FIXTURE, REBASE_MERGED_PR_FIXTURE],
  commits: [MERGED_PR_FIXTURE, MULT_COMMITS_PR_FIXTURE, OPEN_PR_FIXTURE, REBASE_MERGED_PR_FIXTURE]
    .map(pr => [pr.number, MULT_COMMITS_PR_COMMITS]),
  mergeCommits: [
    ["28f63db774185f4ec4b57cd9aaeb12dbfb4c9ecc", GITHUB_GET_COMMIT],
    [REBASE_MERGED_PR_FIXTURE.merge_commit_sha!, GITHUB_GET_COMMIT_REBASE],
  ],
  newPullRequest: { number: NEW_PR_NUMBER, html_url: NEW_PR_URL },
  notFound: NOT_FOUND_PR_NUMBER,
}, overrides).expectations;
