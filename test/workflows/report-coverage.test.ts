import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";

const load = createRequire(__filename);
let reportCoverage: (options: object) => Promise<void>;
let prepareCoverage: (options: object) => Promise<unknown>;
let directory: string;

const sha = "a".repeat(40);
const run = {
  id: 100, event: "pull_request", conclusion: "success", path: ".github/workflows/coverage.yml",
  head_sha: sha, head_branch: "feature", repository: { id: 1 }, head_repository: { id: 2, owner: { login: "fork" } },
};
const pr = { number: 261, state: "open", head: { sha, repo: { id: 2 } }, base: { ref: "main", repo: { id: 1 } } };

const setup = () => ({
  directory,
  expectedArtifacts: { head: 10, base: 11 },
  context: { repo: { owner: "owner", repo: "repo" }, payload: { repository: { id: 1 }, workflow_run: { id: 100 } } },
  core: { info: jest.fn() },
  github: {
    rest: {
      actions: {
        getWorkflowRun: jest.fn().mockResolvedValue({ data: run }),
        listWorkflowRunArtifacts: jest.fn(),
      },
      pulls: { list: jest.fn(), get: jest.fn().mockResolvedValue({ data: pr }) },
      issues: { listComments: jest.fn(), createComment: jest.fn(), updateComment: jest.fn() },
    },
    paginate: jest.fn()
      .mockResolvedValueOnce([pr])
      .mockResolvedValueOnce([
        { id: 10, name: "coverage-head.json", size_in_bytes: 500, expired: false },
        { id: 11, name: "coverage-base.json", size_in_bytes: 500, expired: false },
      ])
      .mockResolvedValueOnce([]),
  },
});

const writeSummary = (revision: string, covered: number) => {
  fs.mkdirSync(path.join(directory, revision));
  const metric = { total: 100, covered, skipped: 0, pct: "untrusted value is ignored" };
  fs.writeFileSync(path.join(directory, revision, `coverage-${revision}.json`), JSON.stringify({
    total: { statements: metric, branches: metric, functions: metric, lines: metric },
  }));
};

beforeEach(() => {
  ({ reportCoverage, prepareCoverage } = load("../../.github/scripts/report-coverage.cjs"));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-reporter-"));
  writeSummary("head", 90);
  writeSummary("base", 80);
});
afterEach(() => {
  if (directory) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("posts numeric base/head coverage using the PR associated by GitHub", async () => {
  const options = setup();
  await reportCoverage(options);
  expect(options.github.rest.issues.createComment).toHaveBeenCalledWith({
    owner: "owner", repo: "repo", issue_number: 261,
    body: expect.stringContaining("| Lines | 80.00% | 90.00% | +10.00 pp |"),
  });
  const body = options.github.rest.issues.createComment.mock.calls[0][0].body;
  expect(body).toContain("https://github.com/owner/repo/actions/runs/100");
  expect(body).not.toContain("untrusted value");
});

test("updates only the reporter's existing bot comment", async () => {
  const options = setup();
  options.github.paginate.mockReset()
    .mockResolvedValueOnce([pr])
    .mockResolvedValueOnce([
      { id: 10, name: "coverage-head.json", size_in_bytes: 500, expired: false },
      { id: 11, name: "coverage-base.json", size_in_bytes: 500, expired: false },
    ])
    .mockResolvedValueOnce([
      { id: 20, body: "<!-- git-backporting-coverage -->", user: { login: "human", type: "User" } },
      { id: 21, body: "<!-- git-backporting-coverage -->", user: { login: "github-actions[bot]", type: "Bot" } },
    ]);
  await reportCoverage(options);
  expect(options.github.rest.issues.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 21 }));
  expect(options.github.rest.issues.createComment).not.toHaveBeenCalled();
});

test.each([
  { event: "push" }, { conclusion: "failure" }, { path: ".github/workflows/other.yml" }, { repository: { id: 99 } },
])("ignores unrelated or failed runs: %j", async overrides => {
  const options = setup();
  options.github.rest.actions.getWorkflowRun.mockResolvedValue({ data: { ...run, ...overrides } });
  expect(await prepareCoverage(options)).toBeNull();
  expect(options.github.paginate).not.toHaveBeenCalled();
});

test("ignores a stale run after the PR head changes", async () => {
  const options = setup();
  options.github.rest.pulls.get.mockResolvedValue({ data: { ...pr, head: { ...pr.head, sha: "b".repeat(40) } } });
  await reportCoverage(options);
  expect(options.github.rest.issues.createComment).not.toHaveBeenCalled();
  expect(options.github.rest.issues.updateComment).not.toHaveBeenCalled();
});

test("does not report to a PR from a different fork", async () => {
  const options = setup();
  options.github.paginate.mockReset().mockResolvedValueOnce([{ ...pr, head: { sha, repo: { id: 99 } } }]);
  expect(await prepareCoverage(options)).toBeNull();
});

test("rejects oversized artifacts before they are downloaded", async () => {
  const options = setup();
  options.github.paginate.mockReset().mockResolvedValueOnce([pr]).mockResolvedValueOnce([
    { id: 10, name: "coverage-head.json", size_in_bytes: 2 * 1024 * 1024, expired: false },
    { id: 11, name: "coverage-base.json", size_in_bytes: 500, expired: false },
  ]);
  await expect(prepareCoverage(options)).rejects.toThrow("Invalid coverage artifacts");
});

test.each(["not JSON", "{}"])(
  "rejects malformed or inconsistent coverage without publishing it", async data => {
    const options = setup();
    fs.writeFileSync(path.join(directory, "head", "coverage-head.json"), data);
    await expect(reportCoverage(options)).rejects.toThrow("Invalid coverage summary");
    expect(options.github.rest.issues.createComment).not.toHaveBeenCalled();
  }
);

test("uses the newest artifact for each revision after a partial rerun", async () => {
  const options = setup();
  options.github.paginate.mockReset().mockResolvedValueOnce([pr]).mockResolvedValueOnce([
    { id: 10, name: "coverage-head.json", size_in_bytes: 500, expired: false },
    { id: 11, name: "coverage-base.json", size_in_bytes: 500, expired: false },
    { id: 12, name: "coverage-head.json", size_in_bytes: 500, expired: false },
  ]);
  expect(await prepareCoverage(options)).toMatchObject({ artifacts: { head: 12, base: 11 } });
});

test("prints 57 covered out of 100 as 57.00 percent", async () => {
  const options = setup();
  const summary = JSON.parse(fs.readFileSync(path.join(directory, "head", "coverage-head.json"), "utf8"));
  summary.total.lines.covered = 57;
  fs.writeFileSync(path.join(directory, "head", "coverage-head.json"), JSON.stringify(summary));
  await reportCoverage(options);
  expect(options.github.rest.issues.createComment).toHaveBeenCalledWith(expect.objectContaining({
    body: expect.stringContaining("| Lines | 80.00% | 57.00% | -23.00 pp |"),
  }));
});

test.each([101, -1, 0.5])("rejects an invalid covered count of %j", async covered => {
  const options = setup();
  const summary = JSON.parse(fs.readFileSync(path.join(directory, "head", "coverage-head.json"), "utf8"));
  summary.total.lines.covered = covered;
  fs.writeFileSync(path.join(directory, "head", "coverage-head.json"), JSON.stringify(summary));
  await expect(reportCoverage(options)).rejects.toThrow("Invalid coverage summary");
  expect(options.github.rest.issues.createComment).not.toHaveBeenCalled();
});

test("ignores a report if its artifact IDs changed after download", async () => {
  const options = { ...setup(), expectedArtifacts: { head: 99, base: 11 } };
  await reportCoverage(options);
  expect(options.github.rest.issues.createComment).not.toHaveBeenCalled();
});
