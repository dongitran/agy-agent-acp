# Security policy

## Supported versions

Two release lines receive security fixes, each from its own branch and npm dist-tag:

| Line | Branch | npm dist-tag | Install |
|---|---|---|---|
| 0.2.x | `master` | `latest` | `npm install -g agy-agent-acp` |
| 0.1.x | `support/0.1.x` | `latest-0.1` | `npm install -g agy-agent-acp@latest-0.1` |

Only the newest version of each line is fixed. Older lines are not.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting instead:
[report a vulnerability](https://github.com/dongitran/agy-agent-acp/security/advisories/new).

Tell us what you found, how to reproduce it and which version is affected. The maintainer aims to reply within a week. A
confirmed vulnerability is fixed in a new release of each affected line and published as a GitHub security advisory,
crediting you unless you prefer otherwise.

## What is in scope

This adapter runs Google Antigravity's CLI (`agy`) for a client, streams what `agy` does back over ACP, and can export
traces and metrics. These matter most:

- a secret (agy's sign-in, a key in the environment, a token in a prompt or a tool's output) reaching a log, a trace, a
  metric or another session;
- an `agy` run that outlives its turn: a cancelled or closed session whose process keeps working;
- one session's prompt, output or working directory leaking into another session;
- the published package and its release pipeline (the CI workflows, npm provenance).

## How releases are protected

- **Trusted publishing.** Releases are published from GitHub Actions through npm trusted publishing (no long-lived npm
  token), with provenance, so each version traces back to the commit and workflow run that built it.
- **No dependency code next to the publish token.** One job builds and verifies the tarball without any publish permission.
  The publish job installs nothing, runs no package script, and checks the tarball's sha512 before publishing that file.
- **Watched dependencies and workflows.** Actions are pinned to commit SHAs. Dependabot, dependency review, a weekly audit
  of both lines and CodeQL watch the dependencies and the code, and zizmor and CodeQL check the workflows.
