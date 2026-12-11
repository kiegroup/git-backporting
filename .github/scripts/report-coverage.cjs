const fs = require("node:fs");
const path = require("node:path");

const MAX_BYTES = 1024 * 1024;
const MARKER = "<!-- git-backporting-coverage -->";
const METRICS = ["statements", "branches", "functions", "lines"];
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

async function prepareCoverage({ github, context, core }) {
  const { owner, repo } = context.repo;
  const runId = context.payload.workflow_run.id;
  if (!positiveInteger(runId)) {
    throw new Error("Invalid workflow run ID");
  }
  const { data: run } = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: runId });
  if (run.id !== runId || run.repository?.id !== context.payload.repository.id || run.event !== "pull_request" ||
      run.conclusion !== "success" || run.path !== ".github/workflows/coverage.yml" ||
      !/^[a-f0-9]{40}$/i.test(run.head_sha) || !run.head_repository?.owner?.login || !run.head_branch) {
    core.info("Ignoring an unrelated or unsuccessful coverage run");
    return null;
  }

  // Fork runs can have an empty pull_requests array. Resolve the PR through the
  // GitHub API instead of trusting a PR number supplied in an uploaded artifact.
  const matches = pr => pr.state === "open" && positiveInteger(pr.number) &&
    pr.head?.sha === run.head_sha && pr.head?.repo?.id === run.head_repository?.id &&
    pr.base?.repo?.id === run.repository.id && pr.base?.ref === "main";
  const associated = await github.paginate(github.rest.pulls.list, {
    owner, repo, state: "open", base: "main",
    head: `${run.head_repository.owner.login}:${run.head_branch}`, per_page: 100,
  });
  const candidates = associated.filter(matches);
  if (candidates.length !== 1) {
    core.info("No unique current pull request matches this coverage run");
    return null;
  }
  const { data: pullRequest } = await github.rest.pulls.get({ owner, repo, pull_number: candidates[0].number });
  if (!matches(pullRequest)) {
    core.info("The pull request changed since the coverage run");
    return null;
  }

  const uploaded = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, { owner, repo, run_id: runId, per_page: 100 });
  const artifacts = {};
  for (const revision of ["head", "base"]) {
    // A rerun may leave older artifacts with the same name. On a partial retry,
    // the unchanged revision still comes from its latest successful upload.
    const found = uploaded.filter(artifact => artifact.name === `coverage-${revision}.json`)
      .sort((a, b) => b.id - a.id);
    if (found.length === 0 || found[0].expired !== false || !positiveInteger(found[0].id) ||
        !positiveInteger(found[0].size_in_bytes) || found[0].size_in_bytes > MAX_BYTES) {
      throw new Error("Invalid coverage artifacts");
    }
    artifacts[revision] = found[0].id;
  }
  return { run, pullRequest, artifacts };
}

function readSummary(directory, revision) {
  try {
    const filename = path.join(directory, revision, `coverage-${revision}.json`);
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      throw new Error();
    }
    const { total } = JSON.parse(fs.readFileSync(filename, "utf8"));
    const result = {};
    for (const metric of METRICS) {
      const { total: count, covered } = total[metric];
      if (!Number.isSafeInteger(count) || count < 0 || count > 1e9 ||
          !Number.isSafeInteger(covered) || covered < 0 || covered > count) {
        throw new Error();
      }
      result[metric] = count === 0 ? 100 : Math.floor(covered * 10000 / count) / 100;
    }
    return result;
  } catch {
    // Do not echo untrusted report contents, including JSON parser error text.
    throw new Error("Invalid coverage summary");
  }
}

async function reportCoverage(options) {
  const prepared = await prepareCoverage(options);
  if (!prepared) {
    return;
  }
  const expected = options.expectedArtifacts;
  if (!expected || !positiveInteger(expected.head) || !positiveInteger(expected.base)) {
    throw new Error("Invalid selected coverage artifacts");
  }
  if (expected.head !== prepared.artifacts.head || expected.base !== prepared.artifacts.base) {
    options.core.info("Coverage artifacts changed after download; ignoring the older report");
    return;
  }
  const { github, context, core, directory } = options;
  const { run, pullRequest } = prepared;
  const { owner, repo } = context.repo;
  const head = readSummary(directory, "head");
  const base = readSummary(directory, "base");
  const rows = METRICS.map(metric => {
    const delta = head[metric] - base[metric];
    const label = metric[0].toUpperCase() + metric.slice(1);
    return `| ${label} | ${base[metric].toFixed(2)}% | ${head[metric].toFixed(2)}% | ${delta >= 0 ? "+" : ""}${delta.toFixed(2)} pp |`;
  });
  const body = [MARKER, `<!-- coverage-run: ${run.id} -->`, "## Coverage report", "",
    `Commit: \`${run.head_sha.slice(0, 7)}\` · [Coverage run](https://github.com/${owner}/${repo}/actions/runs/${run.id})`, "",
    "| Metric | Base | Pull request | Change |", "| --- | ---: | ---: | ---: |", ...rows,
  ].join("\n");
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: pullRequest.number, per_page: 100 });
  const existing = comments.find(comment => comment.user?.login === "github-actions[bot]" &&
    comment.user?.type === "Bot" && comment.body?.includes(MARKER));
  if (existing) {
    const previous = /<!-- coverage-run: (\d+) -->/.exec(existing.body);
    if (previous && Number(previous[1]) > run.id) {
      core.info("A newer coverage run has already reported");
      return;
    }
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: pullRequest.number, body });
  }
}

module.exports = { prepareCoverage, reportCoverage };
