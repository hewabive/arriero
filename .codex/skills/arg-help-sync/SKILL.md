---
name: arg-help-sync
description: Use when arriero reports that a stored argument-help snapshot differs from its engine checkout — llama.cpp generated help, or the vLLM / SGLang declaration extract — and the Russian Engineering help needs refreshing.
metadata:
  short-description: Sync engine argument Engineering help
---

# Argument Help Sync

Follow the full procedure in `docs/ARGUMENT_HELP_WORKFLOW.md` — it is the single source of truth for this task. Read it before making changes.

Follow the engine's own step list. For llama.cpp check phantom help rows and maintain the required `estimation` class in `apps/api/src/arguments/llama-registry.json`. All engines keep runtime metadata out of article frontmatter. Python authoring contracts live at `content/engine-args/<engine>/_agent-prompt.md`.

In short: review the source diff, edit only the affected Engineering help files, then write the new snapshot/hash and validate.

```bash
# llama.cpp — content/llama-args/llama-server/*.md (no --engine keeps the llama-only behaviour)
pnpm --filter @arriero/api args:docs:source-sync -- --diff
pnpm --filter @arriero/api args:docs:source-sync -- --write

# vLLM / SGLang — content/engine-args/<engine>/args/*.md
pnpm --filter @arriero/api args:docs:source-sync -- --engine <id> --diff
pnpm --filter @arriero/api args:docs:source-sync -- --engine <id> --write

pnpm --filter @arriero/api args:docs:quality
```

Then re-run the plain report for the engine you touched and expect `"inSync": true`.
