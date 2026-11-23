#!/usr/bin/env node
/** Run the synthetic PostgreSQL replay with the configured live model Provider. */
process.env.LOOM_CONTEXT_TASK_PROVIDER = 'live'
await import('./replay-context-task-postgres.mjs')
