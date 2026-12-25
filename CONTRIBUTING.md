# Contributing

Thanks for helping. This is a small package, so the process is short.

## Set up

You need Node 22.22.1 or newer to work on the code, because the pre-commit hook runs lint-staged 17. `.nvmrc` says 24, the
version CI uses for lint and packaging. The package itself runs on Node 20 and newer, and CI tests it on 20, 22, 24 and 26.
You do not need `agy` for the tests.

```bash
npm install              # also installs the Husky git hooks
npm run lint
npm run typecheck
npm test                 # vitest; npm run test:coverage adds the coverage report
npm run build
npm run verify:package   # checks the tarball's contents, then installs it and runs its binary
```

The pre-commit hook runs lint-staged, typecheck and the test suite. CI runs lint and typecheck, the tests on every Node
version above, and the package check. One `CI gate` job stands for all of them, and the branch rules require it.

## Pull requests

- Keep each pull request to one concern. For anything large, open an issue first.
- Write the title as a Conventional Commit: `fix(acp): ...`, `feat(telemetry): ...`, `ci: ...`, `docs: ...`. Pull requests
  are squash-merged, so the title becomes the commit message.
- Fill in the template's four sections: Why, What, Tests, Compatibility.
- Add a test that fails without the change whenever behaviour changes. Tests live in `tests/*.test.ts`, and vitest picks up
  new files on its own.
- Pin any action a workflow uses to a full commit SHA, with the release in a comment
  (`uses: owner/repo@<40 hex characters> # v1.2.3`). The repository rejects unpinned actions.

## Releases

The maintainer releases by bumping `package.json` in the pull request meant to ship. Leave the version alone otherwise.

- Merging to `master` publishes a version npm does not have yet, under the dist-tag `latest`. A merge that leaves the
  version alone publishes nothing.
- `support/0.1.x` publishes 0.1.x versions under `latest-0.1`, and its CI refuses a version from another line. A fix that
  both lines need goes to `master` first, then to the support line in its own pull request.
- Each published version gets a `vX.Y.Z` tag and a GitHub Release at the commit it was built from.
- A manual run of the `ci` workflow with `publish` checked publishes a version that is not on npm yet. For a version that is
  already there, the run only rehearses: npm exchanges the run's token, then stops before uploading.

## Dependencies

Dependabot proposes updates weekly, each release at least a week old. It leaves some packages alone on purpose:

- `@agentclientprotocol/sdk` is pinned to 1.7.0 for wire compatibility with buzz-acp.
- OpenTelemetry's packages must move in lockstep, which Dependabot cannot do.
- vitest's majors wait while CI tests Node 20.
- TypeScript is two npm aliases, which Dependabot does not update. `tsc` is TypeScript 7, the native compiler, installed
  as `@typescript/native`. TypeScript 7 has no JavaScript API, so the name `typescript` holds TypeScript 6.0's API
  (`@typescript/typescript6`) for typescript-eslint. This is the setup the TypeScript 7.0 release notes recommend.

Update those by hand: the ACP SDK and OpenTelemetry together with the agent images that install this package, vitest when
Node 20 leaves the matrix, and the two TypeScript aliases with `npm install -D -E "@typescript/native@npm:typescript@7.x.y"`
and `npm install -D "typescript@npm:@typescript/typescript6@^6.x.y"`. Keep `@typescript/native` pinned to an exact version:
typescript-eslint names it as an optional peer, and with a `^` range a new TypeScript release that satisfies that peer can
make `npm ci` reject the lockfile on Node 20 and 22. Keep the `typescript` alias until typescript-eslint accepts
TypeScript 7.

## Security

Do not report vulnerabilities in public issues; see [SECURITY.md](SECURITY.md).
