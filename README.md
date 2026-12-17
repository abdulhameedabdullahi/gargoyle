# Gargoyle

Watches over your codebase while you sleep. An overnight agent crew, built with Tirion and run on Omega, that finds security issues, has Tirion fix the safe ones, and only lets changes through when SonarQube approves.

Built for the WeMakeDevs Night Shift hackathon.

## Setup

Requires Node 20 or later.

```sh
npm install
cp .env.example .env   # then fill in your SonarQube token, organization and project key
npm run poc            # prints the target's security findings and its quality gate
npm run lookout        # one Lookout scan: queues new findings as case files
npm run detective      # classifies every new case: safe, investigate, or needs a human
npm run vigilante      # asks Tirion to fix the next case on its own branch, and commits it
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

Case files go to `state/cases/` (git-ignored) and the patrol log to `runs/patrol-<date>.log`.

## The crew

| Agent | Status | Job |
| --- | --- | --- |
| The Lookout | built | Pulls open security issues and hotspots from SonarQube and runs `npm audit`; queues each new finding as a case |
| The Detective | built | Classifies each case: safe to fix, needs investigation, or needs a human |
| The Vigilante | built | Asks Tirion to fix exactly one finding on a Gargoyle branch |
| The Warden | planned | Builds, tests, opens a draft PR and holds it until the SonarQube quality gate passes |
| The Steward | planned | Writes the Dawn Briefing |

## AI tools used

Gargoyle is built with Tirion and runs on Omega. Claude Code (Anthropic) was also used to write parts of the code.
