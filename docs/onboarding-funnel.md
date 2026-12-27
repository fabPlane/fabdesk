# Onboarding funnel

fabdesk records first-of-step onboarding events locally and optionally captures them to PostHog
so a landing-page visitor, an account, and an install become one person. There is no PostHog SDK
in the desktop, renderer, or core: `fabdesk-core` POSTs to `{POSTHOG_HOST}/capture/`. Capture is a
complete no-op when `POSTHOG_KEY` is unset.

This is not crash reporting ([sentry.md](sentry.md)) and not the first-party product events gated
by usage-archive consent ([telemetry.md](telemetry.md)). Users can turn the funnel off in
Settings → Privacy (`productAnalytics`, default on). That flag is local to the device and is not
part of Cloud Settings. No analytics permission screen is shown. Capture starts automatically
when a build has a configured key and this setting is enabled. Users can disable it in Settings.
The session-sharing screen and crash reporting remain separate.

Campaign/account-linked activity is pseudonymous, not fully anonymous. Source builds and forks
need no organization secrets; leaving the key unset disables capture. Only the public ingestion
token belongs in distributed binaries, never a personal/admin credential.

Events never include prompts, board files, tokens, emails, project names or paths.

## Website contract (fabplane.com)

The public site owns posthog-js on `/try` and `/community`. Pass the anonymous distinct_id plus first-touch fields
into login and download:

| Query key | Meaning |
| --- | --- |
| `ph_id` | Landing-page PostHog distinct_id |
| `utm_source` `utm_medium` `utm_campaign` `utm_content` `utm_term` | First-touch campaign |
| `gclid` | Ads click id |
| `referrer` (aliases `fp_referrer`, `ref`) | `document.referrer`; credentials and query are stripped |

Put those on:

1. OAuth `return_to` so `/login?return_to=/device?ph_id=…&utm_source=…` survives signup.
2. `/download?ph_id=…` (and `fabplane://open?ph_id=…` Open-app links) so the first desktop launch
   can adopt the same person before sign-in.

Recommended website events (same PostHog project as `POSTHOG_KEY`):

- `landing_view` on `/try`
- `onboarding_account_created` plus `posthog.identify(subject)` on signup, using the same
  principal **subject** the desktop uses after device-flow sign-in. Do not identify by email.

fabdesk then:

1. Reads `ph_id` / UTMs / `gclid` / referrer from argv, `fabplane://` / https download URLs,
   `FABDESK_PH_ID` / `FABDESK_UTM_*` / `FABDESK_GCLID` / `FABDESK_REFERRER`, or
   `POST /funnel/handoff`.
2. Adopts `ph_id` as this install’s anonymous distinct_id (`$create_alias` if we already minted
   `anon_…`).
3. On sign-in, `$identify` with `distinct_id = principal.subject`, `$anon_distinct_id = ph_id`
   (else the install anon id), and `$set_once` of the UTMs, `gclid` and referrer as **person
   properties**.
4. Appends `ph_id` + UTMs onto the device-login URL so `/device` can copy them into `return_to`
   if the site did not already.

## Funnel steps

1. `landing_view` (website `/try`; app fallback `onboarding_landing`)
2. `onboarding_account_created` (website)
3. `onboarding_app_launched`
4. `onboarding_signed_in`
5. `onboarding_first_project` (create, promote a draft, remix, GitHub import, adopt a KiCad board,
   or `project_import_kicad`)
6. `onboarding_first_ai_run`
7. `onboarding_first_review_viewed`

The sign-in screen branches after launch: `onboarding_sign_in_started` then `onboarding_signed_in`
for an account, or `onboarding_sign_in_skipped` for **Skip and run local mode**. Local mode keeps the
install's anonymous id; it never identifies a person or records `onboarding_signed_in`. Releases
before this event recorded local mode as `onboarding_signed_in` under the shared id `local:dev`, so
exclude that distinct_id from older sign-in counts.

Extra activation: `onboarding_sign_in_started`, `onboarding_first_kicad_import`,
`onboarding_first_board_built`, `onboarding_first_route`, `onboarding_first_board_viewed`. Each
`(distinct_id, event)` pair is stored once.

`onboarding_first_board_built` is recorded at the design service after a build
returns `ok: true` with at least one component. This covers built-in agents and
external MCP/HTTP callers. Agent tool-result text, failures, exceptions and empty
boards do not qualify. It means a board was generated; it is not evidence of
DRC/ERC clearance, routing completion, manufacturability or a physically working
board. Native editing without a compile is outside this metric.

For the ad-to-build funnel use `landing_view` → `download_click` →
`onboarding_app_launched` → `onboarding_first_board_built`, a seven-day window,
with optional sign-in/project/AI-run steps as diagnostics rather than mandatory
steps. Filter the landing step to `utm_source=openai`, `utm_medium=cpc`, and the
India campaign; break down by `utm_campaign` / `utm_content` on the landing step.
Do not count `discord_join_click` as a successful design or a completed join.

Installer downloads alone cannot transfer a browser ID to a desktop executable.
After installation, the download page's explicit `fabplane://open?ph_id=…&utm_…`
link must be used to adopt attribution. A manual OS launch or a copied Discord
link may remain unattributed. Do not infer a match from IP, country or timestamps.
The app must be a release containing the funnel instrumentation and compiled
PostHog key; already-installed releases are not changed by setting CI secrets.

## Errors during activation

The same attributed person also receives these first-of-stage milestones:

| Event | Trigger |
| --- | --- |
| `onboarding_first_board_build_error` | Design-service build fails, throws (except cancellation), or returns an empty board |
| `onboarding_first_ai_run_error` | An in-app agent run finishes with status `failed`, including startup failures; `aborted` is excluded |
| `onboarding_first_tool_error` | An in-app agent tool result reports `isError=true` |

These events are once per distinct identity, like the other onboarding milestones.
They measure affected users, **not total errors**. `failure_kind` is restricted to
`build_failed`, `empty_board`, `exception`, `failed`, or `tool_error`;
`tool_group` is restricted to `build`, `route`, `review`, `import`, or `other`.
Raw exception text, stack traces, tool inputs/outputs, project names/paths, prompts
and board files are not sent to PostHog. These events respect `productAnalytics`.

Use a unique-user funnel `landing_view` → `onboarding_first_board_build_error` →
`onboarding_first_board_built` to see recovery, or compare the cohort with any
first-error event against the cohort reaching first-board activation. Apply
campaign filters to the landing step. Tool/AI events cover in-app agent sessions;
external clients are covered for design-service build failures, not every tool.

Detailed crash diagnostics remain in the existing Sentry integration
([sentry.md](sentry.md)), with its separate `errorReporting` switch. Signed-in
users use the same account subject in Sentry and the onboarding funnel. Sentry
is not duplicated as PostHog exception capture, and this does not guarantee
reporting a crash that occurs before the funnel can initialize.

## Usage time

`fabdesk_usage` reports how long the desktop app is really used, on the same person as the
funnel. Unlike the onboarding events it repeats. Each event carries the seconds since the last one:

| Property | Meaning |
| --- | --- |
| `active_seconds` | A fabPlane window had focus and the computer had keyboard or mouse input in the last 60 seconds |
| `open_seconds` | A fabPlane window existed, used or not |
| `agent_seconds` | At least one in-app agent run was in progress (overlapping runs count once; time waiting for an approval is included) |

The Electron main process samples focus and system idle time every 15 seconds
(`apps/desktop/src/main/usage-sampler.ts`) and posts totals to the core's `POST /usage` once a
minute. The core (`apps/core/src/usage-time.ts`) adds agent time and sends an event every 5 minutes
with use, hourly for an app that is only open, and on sign-in, sign-out and quit. Time asleep is
not counted. A desktop report that spans a sign-in, sign-out or change of the analytics setting is
dropped (at most about a minute), so time never reaches the wrong person or covers an opted-out period. No keys, pointer positions, window titles or project details are read.

It respects `productAnalytics` and needs `POSTHOG_KEY`, like the funnel, and is also off with
`FABDESK_TELEMETRY_ENABLED=false` or under CI. Mobile clients and external MCP clients (Claude Code,
Codex) are not measured. Reading a board without input for over a minute counts as idle.

```sql
SELECT toDate(timestamp) AS day, person_id,
       round(sum(toFloat(properties.active_seconds)) / 60) AS active_minutes,
       round(sum(toFloat(properties.agent_seconds)) / 60) AS agent_minutes,
       round(sum(toFloat(properties.open_seconds)) / 60) AS open_minutes
FROM events
WHERE event = 'fabdesk_usage' AND timestamp > now() - INTERVAL 30 DAY
GROUP BY day, person_id
ORDER BY day DESC, active_minutes DESC
```

## Env vars

| Variable | Role |
| --- | --- |
| `POSTHOG_KEY` | Project API key. Capture is off when unset or blank |
| `POSTHOG_HOST` | Ingest host. Default `https://us.i.posthog.com` |
| `POSTHOG_PROJECT_API_KEY` / `FABDESK_POSTHOG_KEY` / `FABDESK_POSTHOG_HOST` | Aliases; the `FABDESK_*` names are also compile-time defines |
| `FABDESK_PH_ID` | Website `ph_id` when launched from a download / open-app link |
| `FABDESK_UTM_*` / `FABDESK_GCLID` / `FABDESK_REFERRER` | First-touch attribution |

Runtime values override a key compiled into the binary. An explicitly empty `POSTHOG_KEY=`
disables a compiled-in key. Release builds read GitHub secrets `POSTHOG_KEY` and optional
`POSTHOG_HOST`. Development and CI send nothing unless those variables are set.

## How to view

This machine: `fabdesk-core funnel` or `GET /funnel` (JSON / `?format=html`).

Ad batch: PostHog funnel insight, unique-user window of 7 days, broken down by person properties
`utm_source`, `utm_campaign` and `gclid`.

```sql
SELECT
  properties.$anon_distinct_id AS anon_id,
  distinct_id,
  event,
  person.properties.utm_source AS utm_source,
  person.properties.utm_campaign AS utm_campaign,
  person.properties.gclid AS gclid
FROM events
WHERE event IN (
  'landing_view',
  'onboarding_account_created',
  'onboarding_app_launched',
  'onboarding_signed_in',
  'onboarding_first_project',
  'onboarding_first_ai_run',
  'onboarding_first_review_viewed'
)
AND timestamp > now() - INTERVAL 7 DAY
```

## Direct download to first launch

The website generates a random fp_dl value for each direct Windows EXE or macOS DMG click.
PostHog receives fp_download_id on the click and, when available, on the first desktop
launch. A release checks once per new profile with onboarding analytics enabled. The ID
is untrusted, confers no privileges, and must never become an account or PostHog identity.

On Windows the manual per-user NSIS install reads HostUrl from its own Zone.Identifier,
leaves the stream intact and stores only a validated token beside the core binary. The core
consumes it on first launch. On macOS the core reads its own app quarantine UUID and looks
up only the corresponding download record in the user's read-only quarantine database.
Neither download URLs nor quarantine metadata are transmitted. Missing metadata, silent
updates, unsupported browsers, older profiles and non-DMG Mac archives can be unattributed.

Release check: download the signed installer from the website in Safari and Chrome on Mac
and Edge and Chrome on Windows. Install normally into a clean test profile. Confirm one
matching token on the website click and first launch, then no token on a second launch
or after signing out. Repeat with analytics disabled and with missing metadata. Verify
launch still succeeds. Count only one-to-one matches within seven days.

## Where in-app AI runs stall

With Product analytics enabled and a PostHog key configured, the core sends
repeatable events alongside the first-use milestones. These events are absent
from the local first-use table. They cover the in-app agent bus only. Standalone
MCP clients and manual edits are outside this measurement.

- Compare daily totals of `fabdesk_run_started` and `fabdesk_run_finished`.
  Runs that cross midnight, daemon exits, identity changes, opt-outs and lost
  captures can all create gaps. There is no run ID to join these events.
- Break down `fabdesk_run_finished` by `status` and `last_stage`, and compare
  median and p90 `duration_ms` by version. The last tool requested can be
  unrelated to the cause of a failure. `none` means no tool was requested.
  Keep user aborts separate from failures.
- Each finished run emits one `fabdesk_run_stage` per tool category it used.
  Unknown tools share `other`. Only explicit tool errors count. A completed
  run with errors may indicate recovery. Repeated calls may be intentional.
  Pending calls had no result at run end. Longest result time excludes them.

Use this PostHog SQL query to rank stages by runs with repeated errors.
Check the denominator and affected people before prioritizing a stage.

```sql
SELECT
  properties.stage AS stage,
  count() AS runs_using_stage,
  uniq(person_id) AS people,
  countIf(toInt64(properties.errors) >= 2) AS repeated_errors,
  uniqIf(person_id, toInt64(properties.errors) >= 2) AS people_with_repeated_errors,
  countIf(toInt64(properties.errors) > 0 AND properties.status = 'completed') AS completed_with_errors,
  countIf(toInt64(properties.pending) > 0) AS missing_results,
  quantileIf(0.9)(toInt64(properties.longest_result_ms),
    toInt64(properties.calls) > toInt64(properties.pending)) AS p90_longest_ms
FROM events
WHERE event = 'fabdesk_run_stage' AND timestamp > now() - INTERVAL 7 DAY
GROUP BY stage
ORDER BY repeated_errors DESC
```

For failures after the app accepted a chat message, filter
`fabdesk_run_finished` to `status = failed` and break down by `agent`,
`last_stage` and `agent_error`. A configuration error with `last_stage = none`
is a useful starting point for agent startup issues. The optional error
category is a local heuristic over agent diagnostics. The first recognized
category wins, and unrecognized diagnostics produce `other`. No diagnostic
text is sent. A completed run can also have encountered a recoverable error.
