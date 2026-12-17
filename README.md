# Gargoyle

Watches over your codebase while you sleep. An overnight agent crew, built with Tirion and run on Omega, that finds security issues, has Tirion fix the safe ones, and only lets changes through when SonarQube approves.

Built for the WeMakeDevs Night Shift hackathon.

## Setup

Requires Node 20 or later.

```sh
npm install
cp .env.example .env   # then fill in your SonarQube token, organization and project key
npm run poc            # prints the target's security findings and its quality gate
```

## AI tools used

Gargoyle is built with Tirion and runs on Omega. Claude Code (Anthropic) was also used to write parts of the code.
