# Fork maintenance

Public fork: https://github.com/Madokamaes/codex-usage-desktop
Upstream: https://github.com/itvincent-git/codex-usage-desktop (MIT; license retained).
The primary added feature is **per-account session quota tracking / 分账号会话额度统计**.
Account filters apply to daily, monthly, model, project, and session usage. Attribution
records the account that opened newly observed sessions; earlier sessions without recorded
identity remain unknown. Live limit cards still describe the currently authenticated account.

## Daily TPS and custom dates (3.8.8)

The overview can switch between usage/cost and daily estimated TPS. Its average
uses sampled output tokens divided by the sum of their request durations, including
reasoning and first-token waiting. Tool execution and idle time between turns are
excluded. Daily details support TPS sorting; model rows show their own averages.
The UI shows the number of measured calls and their output-token coverage. Missing
timing produces `--` and chart gaps, rather than a zero speed.

The scanner prefers response-ID-deduplicated `token_usage_record` entries and skips
their mirrored `token_count` events. Older logs use generation-end timestamps and
the preceding task start or last tool result when available. Untimed, zero-duration,
and incomplete windows are excluded. Timing samples are stored with daily model
rollups; upgrading invalidates the parser cache once and preserves account assignments.
Plain and compressed sessions share the same parser and cache key.

Existing date presets remain available. The Custom option opens independent start
and end calendars with month/year selectors and date inputs, validates the endpoints,
and supports a single day or ranges across months and years. The applied range is
shared by overview, daily, model, project, and export queries. Exports include daily
TPS and sample counts.

Native regression: set `CODEX_HOME` and `CODEX_TPS_FIXTURE` to the absolute
`src-tauri/target/tps-session-fixture` directory, then run
`node node_modules/@wdio/cli/bin/wdio.js run ./wdio.tps.conf.ts`.
This uses the isolated e2e application identifier and compressed fixture logs.

## Automatic updates (3.8.4+)

This fork checks its own public GitHub Releases manifest in the background, then downloads,
verifies the updater signature, installs, and restarts automatically. Windows uses a quiet
current-user NSIS update; macOS replaces the app and requests restart after installation.
From 3.8.6, successful checks are cached for five minutes and checked again while the app
remains running. The first check completes before scheduling the next one, including on a
fresh installation. Only the latest result and timestamp are retained; responses do not
accumulate. Failed checks and failed installations retry
after one hour while the app remains running. A dismissed notification does not defer updates.
The settings page retains a manual check/retry control and shows progress or failures.
Local usage databases and account assignments are retained across installations.

Old upstream release caches are cleared when switching update channels. Release notes are
optional: an unavailable GitHub API does not prevent installation from the signed feed.
The release workflow publishes latest.json only after all three platform builds succeed.
No GitHub login or access token is needed by users, and no private signing key is bundled.

Users of the original app or 3.6.1 personal build must install a fork package once: those
installed versions either point to the author or have updates disabled. Future releases
then update automatically. The existing private repository does not need to be made public.

## Publishing a release

1. Keep the updater private key backed up outside the source repository. The public key
   in src-tauri/tauri.conf.json must match the repository's TAURI_SIGNING_PRIVATE_KEY secret.
   Preserve this key across releases so existing installations can verify new packages.
2. Commit the changes and bump package.json, Cargo.toml/Cargo.lock, tauri.conf.json and
   changelog.json together (the existing pnpm release script can do the version bump).
3. Push main and the matching app-vX.Y.Z tag to Madokamaes/codex-usage-desktop.
4. GitHub Actions builds Windows x64, macOS Intel, and macOS Apple Silicon packages,
   signs updater artifacts, and publishes the completed release with latest.json.
   The app ignores a source version whose release has not finished building.

The release workflow can also be rerun using workflow_dispatch with an existing release tag.
Never put updater private keys, GitHub tokens, or local usage/auth data in Git.

Version 3.6.1 adds GPT-6.1 Sol standard API rates verified on 2026-09-30:
$2.00 input, $0.10 cached input, and $10.00 output per million tokens.
Source: https://developers.openai.com/api/docs/models/gpt-6.1-sol
Embedded rates supplement missing entries in cached and remote pricing catalogs;
existing remote rates retain priority so future pricing refreshes can update them.
Supplementing an old cache triggers the existing cost recalculation once.
Version 3.8.5 estimates Fast usage at **2.5x Standard**, matching the included
subscription allowance convention. The scanner reads `thread_settings_applied`
service tiers (`priority` and `fast`), supports in-session switches, and gives an
explicit token-event tier priority over thread settings. Input, cached input, and
output costs are weighted separately; raw token totals are not multiplied.
This is a subscription-equivalent cost estimate, not an API or purchased-credit
invoice. Missing tier records retain the Standard estimate. Cache writes,
long-context premiums, Batch/Flex tiers, and regional premiums remain unsupported.
The session parser version invalidates existing rollups once after upgrade;
account assignments are retained and historical logs are reparsed automatically.

Version 3.8.7 reads Codex's `.jsonl.zst` archives directly. Both storage formats use
the original `.jsonl` path as the cache and account-assignment key, so compression
and later resumption retain attribution. A plain file takes precedence when both
representations exist. Existing unknown assignments remain unknown, and newly
discovered archives without an assignment are not attributed to the current login.
Session details and agent metadata use the same reader, including when Codex changes
the storage format between scanning and opening a session.

The Windows native regression uses an isolated fixture and the e2e application
identifier. From the repository root in PowerShell, set
`CODEX_COMPRESSED_SESSION_FIXTURE` and `CODEX_HOME` to the absolute
`src-tauri/target/compressed-session-fixture` directory, then run
`pnpm exec wdio run ./wdio.conf.ts --spec ./e2e/compressed-sessions.spec.ts`.
It checks historical account filtering, session details, monthly rendering,
duplicate representations, and cache reuse. The fixture test skips unless both
environment variables match this exact target directory.

Verified locally on 2026-10-14 for 3.8.7: 154 Rust tests, 195 Vitest tests,
seven release-script tests, TypeScript checks, and three native WDIO checks passed.
Windows NSIS packaging and local installation succeeded. Recovery against a
database backup restored all compressed-session rollups and preserved every
pre-existing account assignment.

Every release must provide `releasedAt` and a concise first changelog line in each
supported language. The dashboard displays that main fix, version, and timestamp
in UTC+8 prominently, including while usage data is loading. Native e2e builds
use a separate application identifier to keep production data and updater state
isolated. Do not copy or launch build artifacts over the user's running client.

All usage entry points share a backend query cache: successful results last 15 seconds,
errors last 60 seconds. CLI fallback results (success or error) last 60 seconds. Calls queued
behind an active query reuse its result. An auth file timestamp change invalidates cached
account data; explicit quota-window activation invalidates both caches before verification.

Background commands use CREATE_NO_WINDOW on Windows and app-server uses approval policy never.
Windows personal builds hold a named mutex to prevent multiple monitoring instances.
CLI start logs include PID and executable path; logs retain three rotated files of up to 8 MiB.

Validation: cargo test --lib --offline; pnpm typecheck; pnpm test;
focused WDIO automatic-updates and pricing specs through the native Tauri app.

Verified locally on 2026-09-30 for 3.8.4: 148 Rust tests, 190 Vitest tests,
seven release script tests, both TypeScript checks, and four native WDIO checks passed.
Windows NSIS packaging and updater signing succeeded. The verifier used the updater's
minisign algorithm, accepted the signed installer, and rejected a changed byte.
The local installation retained both recorded accounts and all 206 session assignments.
