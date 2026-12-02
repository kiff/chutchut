# AGENTS.md

For AI assistants working on this repository.

## Before removing or renaming code

See who calls it first, with Trail-Code's local code map (`@trailhq/trail-code`, pinned at 0.30.5):

- Install it with `npm i -g --ignore-scripts @trailhq/trail-code@0.30.5`, and run every command as `DO_NOT_TRACK=1 TRAIL_CLOUD=0 trail …`.
- Build the map with `trail build`. Never `trail init`: it writes hooks, an MCP server and instruction files into the repository. Never use `--deep`, `init --connect`, `init --team` or `share`. Run it with no model-router keys in the environment, and never in a directory whose `.env` holds secrets.
- **Before deleting, renaming or changing a function's signature, run `trail callers <symbol>` and `trail blast`, and name what you checked in the pull request.**
- The map stays on your machine: `.trail/`, `graft/` and `.ignore` are ignored, and nothing it generates is committed. `trail build` writes `graft/`, `.ignore` and a `.gitignore` line: check `git status` and commit none of them.
