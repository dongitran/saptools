<div align="center">

# 🧰 `saptools`

**A focused monorepo for SAP BTP Cloud Foundry tooling.**

[![GitHub Repo](https://img.shields.io/badge/repo-dongitran%2Fsaptools-181717?style=flat-square&logo=github)](https://github.com/dongitran/saptools)
[![GitHub Stars](https://img.shields.io/github/stars/dongitran/saptools?style=flat-square)](https://github.com/dongitran/saptools/stargazers)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/workspace-pnpm-f69220?style=flat-square&logo=pnpm&logoColor=white)](https://pnpm.io)

Utilities in this repository are designed to make SAP BTP Cloud Foundry workflows easier to automate, easier to script, and easier to reuse across local developer tools.

</div>

---

## ✨ What This Repo Contains

This repository is organized as a monorepo under [`packages/`](./packages).

| Package | Purpose | npm |
| --- | --- | --- |
| [`@saptools/cf-sync`](./packages/cf-sync) | Sync **region → org → space → app** from SAP BTP CF into `~/.saptools/cf-structure.json` | [![npm](https://img.shields.io/npm/v/@saptools/cf-sync.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-sync) |
| [`@saptools/cf-xsuaa`](./packages/cf-xsuaa) | Fetch XSUAA credentials and cached OAuth2 tokens for any CF app | [![npm](https://img.shields.io/npm/v/@saptools/cf-xsuaa.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-xsuaa) |
| [`@saptools/cf-debugger`](./packages/cf-debugger) | Open an SSH debug tunnel to any CF Node.js app from your terminal | [![npm](https://img.shields.io/npm/v/@saptools/cf-debugger.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-debugger) |
| [`@saptools/cf-explorer`](./packages/cf-explorer) | Explore deployed CF app files with safe, read-only SSH workflows | [![npm](https://img.shields.io/npm/v/@saptools/cf-explorer.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-explorer) |
| [`@saptools/cf-inspector`](./packages/cf-inspector) | Capture breakpoints, logpoints, and expression results from CF Node.js apps via CDP | [![npm](https://img.shields.io/npm/v/@saptools/cf-inspector.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-inspector) |
| [`@saptools/cf-function-trace`](./packages/cf-function-trace) | Record a bounded, redacted, replayable function-state timeline for AI-assisted debugging | [![npm](https://img.shields.io/npm/v/@saptools/cf-function-trace.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-function-trace) |
| [`@saptools/cf-live-trace`](./packages/cf-live-trace) | Inject a runtime HTTP trace hook into CF Node.js apps and stream request/response events from the CLI | [![npm](https://img.shields.io/npm/v/@saptools/cf-live-trace.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-live-trace) |
| [`@saptools/cf-logs`](./packages/cf-logs) | Fetch, stream, parse, and redact SAP BTP CF app logs from one CLI and typed Node.js API | [![npm](https://img.shields.io/npm/v/@saptools/cf-logs.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-logs) |
| [`@saptools/cf-tail`](./packages/cf-tail) | Tail every CF app in a space at once: parallel snapshots, multiplexed live stream, chronological merge, and cross-app filters | [![npm](https://img.shields.io/npm/v/@saptools/cf-tail.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-tail) |
| [`@saptools/bruno`](./packages/bruno) | Smart runner for [Bruno](https://www.usebruno.com) collections with CF-aware env metadata and automatic XSUAA token injection | [![npm](https://img.shields.io/npm/v/@saptools/bruno.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/bruno) |
| [`@saptools/sqltools`](./packages/sqltools) | Export SAP HANA service bindings (VCAP_SERVICES) into VS Code SQLTools connections | [![npm](https://img.shields.io/npm/v/@saptools/sqltools.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/sqltools) |
| [`@saptools/cf-hana`](./packages/cf-hana) | Run SQL (SELECT/DML/DDL) against SAP HANA Cloud databases bound to a CF app by region/org/space/app selector | [![npm](https://img.shields.io/npm/v/@saptools/cf-hana.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-hana) |
| [`@saptools/sharepoint-excel`](./packages/sharepoint-excel) | Create, read, append, and update SharePoint-hosted Excel workbooks with app-only Microsoft Graph access | [![npm](https://img.shields.io/npm/v/@saptools/sharepoint-excel.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/sharepoint-excel) |
| [`@saptools/gitport`](./packages/gitport) | Port a GitLab source MR into a destination Draft MR with sequential cherry-picks | [![npm](https://img.shields.io/npm/v/@saptools/gitport.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/gitport) |
| [`@saptools/jira`](./packages/jira) | Jira Cloud CLI and typed API that reuse the JiraOps OAuth token store | [![npm](https://img.shields.io/npm/v/@saptools/jira.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/jira) |
| [`@saptools/cf-otel`](./packages/cf-otel) | Query and analyze OpenTelemetry trace spans already ingested into SAP Cloud Logging's OpenSearch backend | [![npm](https://img.shields.io/npm/v/@saptools/cf-otel.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-otel) |
| [`@saptools/cf-metrics`](./packages/cf-metrics) | Query container CPU/RAM/filesystem and custom OTel metrics already ingested into SAP Cloud Logging's OpenSearch backend | [![npm](https://img.shields.io/npm/v/@saptools/cf-metrics.svg?style=flat-square&color=CB3837&logo=npm&label=)](https://www.npmjs.com/package/@saptools/cf-metrics) |

---

## 🚀 Package Focus

### ☁️ `@saptools/cf-sync`

Reads the CF topology once, so every downstream tool can skip the `cf target` dance.

- 🌍 SAP BTP CF region discovery
- 🏢 org / space / app traversal
- 💾 structured JSON output for local tooling
- 🛠️ both a CLI and a reusable TypeScript API

Docs → [`packages/cf-sync/README.md`](./packages/cf-sync/README.md)

### 🔐 `@saptools/cf-xsuaa`

Turns explicit CF app coordinates into a usable bearer token.

- 🔑 zero-config OAuth2 `client_credentials` from the app's XSUAA binding
- 🌍 region-key based CF API resolution via `@saptools/cf-sync`
- 💾 disk-cached tokens with automatic expiry handling
- 🧩 CLI (`cf-xsuaa get-token-cached ...`) and ergonomic Node API

Docs → [`packages/cf-xsuaa/README.md`](./packages/cf-xsuaa/README.md)

### 🐛 `@saptools/cf-debugger`

Open an SSH debug tunnel to any Cloud Foundry Node.js app from your terminal — no IDE required.

- 🚇 `cf ssh`-based tunnel to the app's Node inspector
- 🔁 session lifecycle handling (start, wait, cleanup)
- 🧰 CLI-first, usable from any shell or editor

Docs → [`packages/cf-debugger/README.md`](./packages/cf-debugger/README.md)

### 🛰️ `@saptools/cf-explorer`

Explore deployed Cloud Foundry app containers without opening a manual SSH shell.

- 🔎 read-only `roots`, `ls`, `find`, `grep`, and `view`
- ⚡ reusable SSH-backed sessions for repeated inspection
- 🧭 file/line candidates for scripts, agents, and debugging tools

Docs → [`packages/cf-explorer/README.md`](./packages/cf-explorer/README.md)

### 🔍 `@saptools/cf-inspector`

Drive Node.js inspector sessions over the Chrome DevTools Protocol from CLI or TypeScript.

- 🎯 breakpoint snapshots with conditional captures
- 📡 non-pausing logpoints and expression evaluation
- 🔁 automatic CF tunnel composition via `@saptools/cf-debugger`

Docs → [`packages/cf-inspector/README.md`](./packages/cf-inspector/README.md)

### 🧭 `@saptools/cf-function-trace`

Turns one exact loaded file and function selector into an offline, replayable execution-state run.

- 🎯 exact V8 source and breakpoint planning with source provenance
- 🧬 full baseline plus granular, hash-verified state patches
- 🛡️ bounded pauses, credential redaction, private retention, and no implicit app restart
- 🤖 paginated JSON queries designed for low-token AI debugging workflows

Install globally with `npm install --global @saptools/cf-function-trace`.

Docs → [`packages/cf-function-trace/README.md`](./packages/cf-function-trace/README.md)

### 🧪 `@saptools/cf-live-trace`

Injects a bounded HTTP trace hook into a running CF Node.js app, then streams request/response events from a plain CLI.

- 🚇 robust CF SSH tunnel setup for a selected app instance
- 🧠 Node inspector startup via `/proc` process discovery and `SIGUSR1`
- 📡 runtime `http`/`https` request capture with body preview limits and NDJSON output

Docs → [`packages/cf-live-trace/README.md`](./packages/cf-live-trace/README.md)

### 📜 `@saptools/cf-logs`

Turn raw CF logs into a reusable engine — snapshot, stream, parse, and persist without coupling to any IDE.

- 📥 recent snapshots and live streams with batched reconnect
- 🧠 normalized rows from JSON, plain text, and router access logs
- 🔐 credential redaction plus a bounded, atomic local store

Docs → [`packages/cf-logs/README.md`](./packages/cf-logs/README.md)

### 🛰️ `@saptools/cf-tail`

Tail every started app in a CF space at once. A higher-level orchestrator built on top of `cf-logs`.

- 🚀 parallel snapshots and a multiplexed live stream across every matching app
- 🧬 chronological row merge with `appName` tagging and per-app coloring
- 🎯 strong selection (`--apps`, `--include-regex`, `--exclude-regex`) and row filters (level, search, source, tenant, status, time)
- 🔁 auto-rediscovery of new/stopped apps for long-running streams
- 📊 `summary` and `errors` shortcuts for whole-space triage

Docs → [`packages/cf-tail/README.md`](./packages/cf-tail/README.md)

### 🎯 `@saptools/bruno`

Runs [Bruno](https://www.usebruno.com) collections against XSUAA-protected CF services with zero token juggling.

- 🏗️ interactive `setup-app` scaffolds a CF-aware folder tree with seeded `__cf_*` metadata
- 🧭 shorthand `region/org/space/app` path resolution
- 🔐 automatic XSUAA token injection via `@saptools/cf-xsuaa`
- 🎯 pin a default CF context with `use`, then run with zero args

Docs → [`packages/bruno/README.md`](./packages/bruno/README.md)

### 🗄️ `@saptools/sqltools`

Exports SAP HANA service bindings from VCAP_SERVICES into VS Code SQLTools connections — from a file, stdin, or a live CF app.

- 📦 parse VCAP_SERVICES JSON and extract HANA credentials
- 🔌 write `.vscode/settings.json` with `sqltools.connections` ready to use
- ☁️ `from-app` pulls VCAP directly from a running CF app via `@saptools/cf-sync`
- 🔁 merge mode preserves existing unrelated connections

Docs → [`packages/sqltools/README.md`](./packages/sqltools/README.md)

### 🗄️ `@saptools/cf-hana`

Runs SQL straight against the SAP HANA Cloud database bound to a CF app — pass only a `region/org/space/app` selector and query.

- 🎯 selector-based connect; credentials resolved automatically via `@saptools/cf-sync`
- ⚡ pooled connections and cache-first credentials for fast repeat queries
- 🛡️ parameterized queries, transactions, read-only mode, and a destructive-statement guard
- 🧭 table/column introspection, query-builder shorthands, and a `cf-hana` CLI

Docs → [`packages/cf-hana/README.md`](./packages/cf-hana/README.md)

### 📊 `@saptools/sharepoint-excel`

Automates SharePoint-hosted `.xlsx` files without relying on delegated-only Graph workbook APIs.

- 🔐 local profiles with OS credential-vault secret storage by default
- 🆕 create workbooks without overwriting existing SharePoint files
- ➕ append JSON records, update A1 cells, add sheets, and read sheets/ranges
- 🛡️ ETag-protected uploads to avoid silently replacing concurrent edits

Docs → [`packages/sharepoint-excel/README.md`](./packages/sharepoint-excel/README.md)

### 🔁 `@saptools/gitport`

Ports one GitLab source MR into another repository as a Draft MR, preserving review context for clean ports and incoming auto-resolved conflicts.

- 🔗 source MR URL input, including GitLab tab URLs like `/diffs`
- 🍒 sequential `git cherry-pick -x` replay into a destination branch
- 📝 Draft MR creation with conflict excerpts for review

Docs → [`packages/gitport/README.md`](./packages/gitport/README.md)

### 🧭 `@saptools/jira`

Turns the JiraOps OAuth session into a scriptable Jira Cloud CLI and TypeScript API.

- 🔁 shared `~/.jira-oauth/tokens.json` token store with JiraOps and `jira-oauth-client`
- 🎫 assigned issue reads, issue details, remote links, transitions, and worklogs
- 📝 issue description, summary, and comment writes with raw ADF retrieval for image-safe round-trip edits
- 🧪 fake-backed E2E tests that avoid real Atlassian network calls

Docs → [`packages/jira/README.md`](./packages/jira/README.md)

### 🔭 `@saptools/cf-otel`

Read-only CLI for OpenTelemetry trace spans already ingested into SAP Cloud Logging's OpenSearch backend.

- 🔍 twelve commands — `sample`, `mapping`, `find`, `top`, `count`, `spans`, `span`, `fields`, `selftime`, `gaps`, `detached`, `diff`
- 🔐 credential discovery via existing service keys and bindings first; a SAML toggle only as an explicit, opt-in last resort
- 🧭 `--region`/`--org`/`--space` targeting with ambient `cf target` fallback

Docs → [`packages/cf-otel/README.md`](./packages/cf-otel/README.md)

### 📊 `@saptools/cf-metrics`

Read-only CLI for container CPU/RAM/filesystem and custom OTel metrics already ingested into SAP Cloud Logging's OpenSearch backend — the "how did resource usage look over the last N hours" tool `cf app`'s point-in-time snapshot can't answer.

- 📈 kind-aware time-bucketed history for gauge, sum, and histogram metrics
- 🔎 `sample`/`mapping`/`fields`/`names` for blind exploration, same discovery flow as `cf-otel`
- 🏆 `top` for cross-app outlier ranking, `watch` for live polling during a deploy or incident (see the package README for a known `container.cpu.usage` unit caveat)
- 🔐 same credential discovery as `cf-otel` — service keys and bindings first, SAML toggle only as an explicit, opt-in last resort

Docs → [`packages/cf-metrics/README.md`](./packages/cf-metrics/README.md)

---

## 🧱 Monorepo Tooling

The workspace uses:

- `pnpm` for package management
- `turbo` for task orchestration
- TypeScript + ESLint across packages

Common root commands:

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test:unit
pnpm test:e2e
```

Run a command for one package only:

```bash
pnpm --filter @saptools/cf-sync build
pnpm --filter @saptools/cf-sync test:unit
```

### Dependency updates

Dependabot checks for updates every Monday after its configuration lands on the default branch. A release must be seven days old before Dependabot proposes it as a version update. Security updates are not delayed.

- The npm check covers the root pnpm workspace, including package manifests and `pnpm-lock.yaml`. It groups minor and patch updates by dependency type and keeps Vitest and its coverage provider together across major versions.
- The GitHub Actions check tracks action references used by workflows. The `node-version` values and the root `packageManager` version are maintained explicitly. Keep `packageManager` at pnpm 10.16 or newer: Dependabot passes the seven-day window to pnpm's `minimumReleaseAge` so transitive dependencies wait too, and older pnpm versions ignore it.
- The Docker check tracks the official Cloud Foundry CLI image within v8. All four live CF E2E workflows use the same tag and digest from the shared installer.

CF CLI updates run a smoke test that installs the binary and checks its reported version without logging into CF. The live E2E jobs skip Dependabot PRs because they use SAP credentials, so an update first runs against live CF on the push to `main` after the merge. Merge updates after checking the diff and CI results. See [the Dependabot configuration](.github/dependabot.yml) and [update job logs](https://docs.github.com/en/code-security/how-tos/view-and-interpret-data/view-dependabot-logs).

---

## 🗂️ Repository Layout

```text
.
├── packages/
│   ├── cf-sync/
│   ├── cf-xsuaa/
│   ├── cf-debugger/
│   ├── cf-explorer/
│   ├── cf-inspector/
│   ├── cf-function-trace/
│   ├── cf-live-trace/
│   ├── cf-logs/
│   ├── cf-tail/
│   ├── bruno/
│   ├── sqltools/
│   ├── cf-hana/
│   ├── sharepoint-excel/
│   ├── gitport/
│   ├── jira/
│   ├── cf-otel/
│   └── cf-metrics/
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

---

## 👨‍💻 Author

**dongtran** ✨

## 📄 License

MIT

---

Made with ❤️ to make your work life easier!
