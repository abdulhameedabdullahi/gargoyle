# Gargoyle

Watches over your codebase while you sleep. An overnight agent crew, built with Tirion and run on Omega, that finds security issues, has Tirion fix the safe ones, and only lets changes through when SonarQube approves.

Built for the WeMakeDevs Night Shift hackathon.

## Setup

Requires Node 20 or later.

```sh
npm install
cp .env.example .env   # then fill in your SonarQube token, organization and project key
npm run patrol         # the whole crew, all night: until dawn (PATROL_HOURS, default 6)
npm run poc            # prints the target's security findings and its quality gate
npm run lookout        # one Lookout scan: queues new findings as case files
npm run detective      # classifies every new case: safe, investigate, or needs a human
npm run vigilante      # asks Tirion to fix the next case on its own branch, and commits it
npm run warden         # builds, tests and pushes it, opens a draft PR, and waits for the quality gate
npm run steward        # writes the Dawn Briefing to reports/dawn-<date>.md
npm test
```

`npm run lookout` also needs `TARGET_REPO_PATH`, a local clone of the target repo, for `npm audit`.
The Detective decides by rules first. Only rules it does not know go to the lite model in
`DETECTIVE_MODELS`, and a model can at most say "investigate", never "safe". With no model
configured, unknown rules go to a human.

The Vigilante runs `tirion --prompt` headlessly in the target clone, on a `gargoyle/<key>` branch.
Tirion only edits files; Gargoyle checks `git status` itself and commits only a change confined to the
finding's file (`package.json` and the lockfile for npm fixes). Anything wider is reverted and escalated.
`TIRION_ROUTES` lists models to fall back to when one runs out of quota; when all are out, the case
waits for the next try instead of failing. Tirion transcripts go to `runs/tirion/`, which is git-ignored
because a transcript can contain the code being fixed, secrets included.

The Warden pushes only to `GITHUB_TARGET_REPO` and opens every PR as a draft. A draft is marked
ready only when the SonarQube quality gate passes and the Detective called the case safe; cases that
need investigation stay drafts for review. A failed build, test run or gate goes back to Tirion once;
a second failure closes the draft and escalates. Gargoyle never merges.

The Steward writes the Dawn Briefing from case files and the patrol log; every number in it is
counted by code. It copies each reported case to `reports/cases/` (secrets redacted) so every line
of the briefing links to evidence in the repo.

Case files go to `state/cases/` (git-ignored) and the patrol log to `runs/patrol-<date>.log`.

## The patrol

`npm run patrol` runs the night. The Lookout and Detective scan, then cases move one at a time
through the Vigilante and the Warden until the queue is empty; the Lookout scans again every 30
minutes, and the patrol log gets a heartbeat every 10 minutes when nothing else happens. At dawn
the Steward writes the briefing.

**Pull the plug.** Every step is checkpointed in `state/patrol.json` before it starts, and every
outside effect (branch, commit, push, PR) is recorded in its case file and checked before it is
repeated. Kill the process at any point and run `npm run patrol` again: it resumes the same night
at the same case and step, and logs `RESUMED patrol ... at step fix of case ...`. Ctrl+C once
stops after the current step; twice stops at once. `--fresh` starts a new night.

**Districts.** By default the patrol watches the one target set in `.env`. To add the
MedicineLink fallback, copy `districts.example.json` to `districts.json` and fill it in. Districts
are worked in order: the Lookout scans MedicineLink only when BloodLine has nothing left to fix, and
BloodLine's cases always go first. Each district has its own clone, SonarQube project, GitHub
copy and token, and the Warden only pushes to that district's own copy. The Dawn Briefing names
the district of each case.

The patrol runs as an Omega agent process (`night-watch`) that starts each crew member as its own
agent process, and mirrors every checkpoint into its Omega memory.

## The crew

| Agent | Status | Job |
| --- | --- | --- |
| The Lookout | built | Pulls open security issues and hotspots from SonarQube and runs `npm audit`; queues each new finding as a case |
| The Detective | built | Classifies each case: safe to fix, needs investigation, or needs a human |
| The Vigilante | built | Asks Tirion to fix exactly one finding on a Gargoyle branch |
| The Warden | built | Builds, tests, opens a draft PR and holds it until the SonarQube quality gate passes |
| The Steward | built | Writes the Dawn Briefing |

## AI tools used

Gargoyle is built with Tirion and runs on Omega. Claude Code (Anthropic) was also used to write parts of the code.
