# NightTrace

NightTrace is an automated agent team that performs routine developer tasks overnight on a target repository.

## Overview

NightTrace consists of five agents (Scout, Lead, Fixer, Checker, Reporter) that work sequentially to:
- Run tests and identify issues
- Prioritize and select jobs for the night
- Implement fixes
- Verify fixes
- Create reports and pull requests

## How to Run

1. Clone the repository
2. Install dependencies: `npm install`
3. Set up environment variables in `.env` based on `.env.example`
4. Start a night shift: `npm run night -- --target <path-to-target-repo>`

## Project Structure

```
nighttrace/
├── src/
│   ├── cli.ts
│   ├── agents/<agent>.ts
│   ├── state.ts
│   └── log.ts
├── test/
├── runs/
│   ├── night-shift.log
│   └── <night>/
│       ├── state.json
│       ├── jobs/
│       │   └── <job-id>.json
│       ├── morning-report.md
│       └── morning-report.html
├── package.json
├── tsconfig.json
├── .env.example
└── .devcontainer/
    └── devcontainer.json
```

## How this was built
Built during Night Shift (17-23 Dec 2026), in my own time, with no employer code, data or secrets.
Main build tool: Tirion. Planning help (no code): Claude. Agents: Omega. Checks: SonarQube Cloud. Local model: Ollama.

## Development

### Prerequisites
- Node.js >= 22.18
- TypeScript
- Ollama (for local model)

### Setup
```bash
npm install
```

### Testing
```bash
npm test
```

### Linting
```bash
npm run lint
```

### Building
```bash
npm run build
```