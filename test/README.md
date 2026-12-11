# Test fixtures

Run `npm test` for the suite, or `npm test -- --coverage` for all source coverage.
Jest enforces the coverage baseline from before the mock-github replacement.
Use `npm test -- --runInBand --randomize --seed=20261211` to check test ordering.

## HTTP APIs

GitHub and Codeberg fixtures use real Octokit clients and Nock. Import the relevant
`github-client-mock-support` or `codeberg-client-mock-support` helper. GitLab's
existing Axios fixtures are in `gitlab-client-mock-support`.

Defaults are optional and reusable within one test. Pass an overrides callback
to register strict responses before the defaults:

```ts
mockGitHubClient("https://github.example/api/v3", scope => {
  scope.get("/api/v3/repos/owner/reponame/pulls/2368")
    .reply(404, { message: "Not found" });
});
```

The returned scope is nonpersistent: custom endpoints added to it retain normal
Nock call-count semantics. Use the callback to override an existing default route.
For focused client contract tests, use Nock directly without default fixtures.
Native Nock predicates, `.query()`, `.times()`, response headers, sequential replies,
and `.replyWithError()` are available without another abstraction.

`test/setup.ts` blocks network access, fails unexpected requests (including errors
swallowed by application code), checks required expectations, and clears all
interceptors after each test. Keep endpoint expectations independent of request
ordering when the application sends requests concurrently. `NOCK_OFF=true` is
rejected so tests cannot accidentally call live APIs.

## Native Git

`createGitFixture()` creates a temporary work directory, a bare local `origin`,
`main`, two pushed branches with distinct commits, and a local-only branch.
Its checked `run(directory, ...args)` helper runs real Git without a shell.
Always call `cleanup()` in teardown.

The Git CLI suite creates a fixture for each test and scopes the process's Git,
home, and XDG environment to it, restoring the environment afterward. This also
isolates simple-git subprocesses, which deliberately strip ambient `GIT_*`
variables. User Git configuration, signing, hooks, and repository/index variables
exported by a Git hook must not affect the repositories being tested.
