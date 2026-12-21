# Agent Build Controller — implementation handoff

Design prepared 2026-09-14. This directory contains a specification, not a working controller.

Build a local system that takes a user's request through Astra architecture, Claude Code implementation, independent executable checks, inexpensive GPT review, and selective Astra escalation. Minimize repeated Astra context without making a cheaper reviewer's unverified approval the definition of success.

Read in this order:

1. [Architecture and contracts](ARCHITECTURE.md)
2. [Acceptance tests and evaluation](ACCEPTANCE.md)
3. [Agent prompt templates](PROMPTS.md)
4. [Claude Code build prompt](CLAUDE_BUILD_PROMPT.md)

The implementation is a standalone Python CLI with SQLite and Git worktrees. Version 1 uses supported Codex and Claude Code CLI interfaces. Native delivery into an existing Codex app conversation is a separate integration milestone, not an assumed CLI feature.

Model names are configuration, not hardcoded aliases. Astra is the required architect/escalation model. The operator selects a cheaper GPT reviewer available to their account. A startup check must establish actual access and record model identity; no silent fallback.

An accepted task leaves a tested candidate commit and a completion report. It does not automatically merge, publish, or deploy.

An opt-in shadow experiment can log what small local decision models would have chosen at the controller's bounded decisions, without ever acting on them: [docs/SHADOW_DECISIONS.md](docs/SHADOW_DECISIONS.md).
