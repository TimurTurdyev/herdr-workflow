# Agent Usage collector

## Command and document format

```text
Modified from Herdr Power Tools 2905dda: Claude Code's profiles (~/.claude-<id>), each read as ~/.claude alone.
collect.mjs: token usage of Claude Code, Codex, Grok and GitHub Copilot CLI on this machine, as one
JSON document.

  node collect.mjs [flags]
  node --input-type=module -e "$(cat collect.mjs)" -- [flags]

Flags:
  --home <dir>    the home folder every source is read from (default: the user's)
  --state <dir>   where history and caches are kept (default: <home>/.local/state/herdr-usage)
  --no-state      read and write no history and no cache
  --no-rg         don't use ripgrep even when it is on PATH
  --now <ms>      the time to count days from (tests)
  --no-devcontainers  skip Docker and show only host usage, without removing container history
  --no-claude, --no-codex, --no-copilot, --no-grok  don't read that agent's files, and leave its history,
                  limits and models out of the answer (kept on disk)
  --docker-timeout <ms>  how long docker may take to answer (default 3000; a copy gets 10 times that)
  --pretty        indent the JSON
  --limits        Claude and Copilot quota caches plus codexIds for the sidebar.
                  Session files are not opened by this poll.

Environment:
  GROK_HOME            where Grok keeps its sessions (default <home>/.grok), when --home is not given
  COPILOT_HOME        where Copilot CLI keeps its files (default <home>/.copilot), when --home
                      is not given
  COPILOT_CACHE_HOME  where Copilot CLI keeps its cache, with copilot-user-cache.json (default the
                      platform's cache folder: %LOCALAPPDATA%\copilot, ~/Library/Caches/copilot,
                      $XDG_CACHE_HOME/copilot), when --home is not given; LOCALAPPDATA and
                      XDG_CACHE_HOME too
  HERDR_USAGE_DOCKER  the command run in place of `docker`, as a JSON array whose first item is the
                      program and the rest its first arguments: ["node","/tmp/fake-docker.js"].
                      For the tests, whose stand-in for docker is a script: Windows starts no
                      script by its name. Unset or empty: `docker`, from PATH.

Claude Code's profiles (claudeProfiles): another one's rows, sessions, top, recent and stats-cache
carry `profile`, its reading is limits.claudeProfiles[id], its state is in *-profiles.json.

Node >= 18, no dependencies. Prints one JSON document on stdout; errors go to
stderr with exit code 1. Missing sources are empty parts, never errors.

The document (v3):
  rows      one per local day (and hour, for the last HOURLY_DAYS), agent, place, project, model
            and subagent flag: replies (n), tokens (in: uncached input, out, cr: cache read, cw:
            cache write) and cost in USD. Claude's cost is Claude Code's own; Codex's is an
            estimate from CODEX_PRICES (est: true), worked out when the document is printed, so
            a new price table re-prices the past. A model with no price has cost null. `where`:
            host (this machine's transcripts), container (a dev container's, `box` its name) or
            eval (a `claude plugin eval` run of the project, from its result file: tokens only
            while its trace was kept, else its cost alone; the judge's cost a row with n 0)
  sessions  sessions a day, per project (an eval run is one)
  limits    claude: the statusline's reading as believed (claudeStep), its trail, its restarts
            (resets of the limit inside the window) and earlier weeks; codex: the newest
            rate_limits (primary, secondary, plan) and, for its weekly window, the reading, the
            hourly trail, recent samples and its restarts (week: { pct, resets, trail, samples, restarts },
            codexTrail) and the earlier weeks' peaks (weeks)
  top       the TOP_MOST biggest sessions by tokens of the last TOP_DAYS, both agents, no eval run,
            each with its models' tokens and cost (models: { model: [tok, cost or null, input,
            output, cache write, cache read] })
  recent    what each project spent in the last 60 and 15 minutes with each model (replies,
            tokens, cost)
  other     the models each agent ran that are not its own vendor's, by this machine's own
            record (otherModels): { claude: [model], codex: [model] }. Their rows are as any
            other's, with the cost Claude Code made up for them: the dialog sorts them out
  older     Claude Code's own daily counts from before the first transcript
  punch, punchDays, took (evals: { files, runs, traces, ms } when there is an eval result file)
  off       the agents left out by a --no-<agent> flag

Copilot (copilotLine): its rows carry `pr`, the premium requests its calls cost (the record's
`cost`, a multiplier, not dollars), and `byok: true` for a call on the person's own key (0
requests, out of the quota). Its cost is null. limits.copilot is the newest premium_interactions
quota snapshot: { at, entitlement, unlimited, month: { pct, resets, trail, samples, restarts } }
and the earlier months' peaks (months), kept in copilot.json.
```

## Grok

The collector reads local `usage.json` snapshots for daily or hourly rows and session counts. It uses each turn's `endedAt` and the session folder's working directory. Copied turns retain their original timestamp and turn number. Among matching turns the earliest session supplies the current figures. Grok-generated UUIDv7s record creation time. For custom session IDs the first dated turn is an upper bound, so attribution can be ambiguous when histories overlap across projects.

`in`, `out`, `cr` and `cw` are disjoint. The optional `unclassified` field holds the remainder of a known total when its type cannot be inferred. Add all five for the token total. Each turn contributes one reply to its primary model. Cost is an estimate in USD from `costUsdTicks / 1e10`. When any turn in a row lacks a price, the row's total cost is `null`. Grok rows are recomputed from the snapshots on each run, so edits to settled days take effect and removed snapshots no longer contribute. Quota readings are unavailable from this source.

## Model classification

```text
Other models (issue #38): the models that are not Anthropic's through Claude Code or OpenAI's
through Codex. They may run on the person's own machine (Ollama, LM Studio) or be another
vendor's, paid (DeepSeek, GLM, a gateway's): the transcripts don't say which, only that the agent
has no price for them. Claude Code run against such a model (through ANTHROPIC_BASE_URL) counts
it at its default model's price and sets `hasUnknownModelCost` on the session's cost-state (read
in Claude Code 2.1.337's own code: no price found marks the flag and takes the default model's
price, else a built-in one). The flag is the session's, not a model's, and it stays set: a
resumed or forked session inherits it, and an older Claude Code sets it for a Claude model
released after it. So a model is other when it ran in a flagged session and never in one without
the flag, and its name doesn't say Claude. Codex: a session's `model_provider` other than
OpenAI's (ollama, lmstudio, the older oss, a provider of the person's config), for a model never
run on OpenAI's and with no price in CODEX_PRICES. What each machine saw is kept in models.json,
so a model stays other after its transcripts are gone. Another vendor's model served under a
Claude name (DeepSeek and Z.ai accept Claude names and answer with their own models), and a
Claude or OpenAI model served under a name of its own, can't be told from this: the person says
so in Power Tools Settings, and the dialog applies it, with the prices they give.
seen: { claude: { flagged: Set, priced: Set }, codex: { ... } } → { claude: [model], codex: [model] }
```

## Dev containers

```text
Dev containers are found by the label devcontainer.local_folder, running or not. Their transcripts
are read with `docker cp <id>:<dir> -` (a tar on stdout, which works on an exited container too)
and kept, slimmed to what the collector uses, in <state>/containers/<id>.json:
  - an exited container whose FinishedAt is unchanged is not asked again;
  - a running one is listed with `docker exec find` and only the files whose size or mtime changed
    are fetched (`docker exec tar`); if exec fails there, the whole folder is copied again;
  - without state, everything is copied on every run.
Every docker child has a timeout and is killed after it.
```

## Historical rows and quota trails

A history.json without `paths` was written when a worktree on Windows stayed a project of its
own, and a dev container there was named by its whole folder (their paths have `\` between
their parts, which nothing looked for). Only Windows paths are looked at, and a project the scan
prints now for this machine itself is mapped already.
  - A worktree's row that the scan still reads (the same day, agent, model and the rest, in
    that folder) is dropped: the scan's row for the repository has it. Any other moves to the
    project the mapper gives it now, added to what is there: nothing else knows that usage any
    more, be it of the same day and folder (another agent's or model's transcript, deleted).
  - A container's row is renamed. Where the new name has a row already, they are the same row
    under two names, and the bigger stays.
So a file an older collector wrote in between (it drops `paths`, and puts the old rows back
for the days it can still read) is put right again and nothing is counted twice.
→ whether anything changed.

A Codex window's readings [ms, pct] (copies and other limits already left out) as its trail.
Inside a window it only rises, at most one point an hour (a rise inside the hour of the last
point moves that point). A reading under the last by fewer than CHECK_POINTS is noise; one by
CHECK_POINTS or more is held, and believed as a reset of the limit once a reading at least
CONFIRM_MS later is as low, with none in between that denies it: OpenAI's servers have
disagreed for an hour about the window (0% from one, 9% from another, turn by turn), and in 60
weeks of readings no reset was found that way. A reset is a restart [the time of the first low
reading, the reading before it], and two points that a later rise never moves (the first low
reading and the one that confirmed it), so the trail read again says the same.
Keep recent readings, including flat ones, for the chart's burst projection. One per minute
bounds the snapshot even when many sessions report the same account limit.

## Codex profiles

The default profile reads `~/.codex`. Each `~/.codex-<id>` with sessions or archived_sessions
gets a separate source. The first path to a session directory wins, starting with the default.
The collector groups events by profile before deduplication and keeps the extra weekly trails
in limits-codex-profiles.json. Rows, sessions and recent usage carry the profile suffix.
The full document exposes the named readings under `limits.codexProfiles[id]`. The sidebar
uses `limits.codexIds` to poll active session folders independently.

## Claude weekly resets

Each Claude session writes its own latest reading to the status line cache. A redraw can
restore a lower number from an idle session. A genuine quota reset can also lower the
number without moving the end of the weekly window.

When the status line tracks individual sessions in `week.seen`, the collector uses the
reported peak. A drop of at least `CHECK_POINTS` counts as a restart at the first new
sample. A rise back into the previous range is accepted from a session whose reading has
changed since the previous poll. A newly observed session may still carry an old reading.

Without session tracking, the collector holds a possible restart until a second write
at least `CONFIRM_MS` later confirms it. It applies the same check to a rebound within
the old range. Conflicting readings cancel the pending change. The trail records the
first lower reading's time and the previous percentage. Samples before a restart are
ignored unless they exceed the previous peak.

## Plugin evaluations

`claude plugin eval` stores its transcripts outside the project. Its aggregate result
files include costs and turn counts. The temporary trace holds token counts and can
disappear after the run. The collector saves these counts in `evals.json` and reuses
them while the result file is unchanged.

## Copilot quota cache

The CLI stopped including quota snapshots in session files after 1.0.108. The collector
uses the latest plan response in `copilot-user-cache.json`, with two comment lines before
the JSON object. The response includes the monthly reset and premium interactions across
Copilot clients. Older session snapshots serve as a fallback.
