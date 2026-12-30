---
trigger: model_decision
description: "Apply when optimizing performance, diagnosing slow builds or queries, managing context window, or tuning SSR and worker concurrency."
---

# Performance Optimization

## Model Selection Strategy

**Haiku** (90% of Sonnet capability, 3x cost savings):
- Lightweight agents with frequent invocation
- Pair programming and code generation
- Worker agents in multi-agent systems

**Sonnet** (Best coding model):
- Main development work
- Orchestrating multi-agent workflows
- Complex coding tasks

**Opus** (Deepest reasoning):
- Complex architectural decisions
- Maximum reasoning requirements
- Research and analysis tasks

## Context Window Management

Avoid last 20% of context window for:
- Large-scale refactoring
- Feature implementation spanning multiple files
- Debugging complex interactions

Lower context sensitivity tasks:
- Single-file edits
- Independent utility creation
- Documentation updates
- Simple bug fixes

## Extended Thinking + Plan Mode

Extended thinking is enabled by default, reserving up to 31,999 tokens for internal reasoning.

Control extended thinking via:
- **Toggle**: Option+T (macOS) / Alt+T (Windows/Linux)
- **Config**: Set `alwaysThinkingEnabled` in `~/.claude/settings.json`
- **Budget cap**: `export MAX_THINKING_TOKENS=10000` (bash) or `$env:MAX_THINKING_TOKENS = "10000"` (PowerShell)
- **Verbose mode**: Ctrl+O to see thinking output

For complex tasks requiring deep reasoning:
1. Ensure extended thinking is enabled (on by default)
2. Enable **Plan Mode** for structured approach
3. Use multiple critique rounds for thorough analysis
4. Use split role sub-agents for diverse perspectives

## Build Troubleshooting

If build fails:
1. Use **build-error-resolver** agent
2. Analyze error messages
3. Fix incrementally
4. Verify after each fix

## MTMS SSR, Query & Worker Performance Standards

- **SSR Session Deduplication**: Wrap per-request session lookup (`getSessionUser` in `src/lib/auth-server.ts`) with `React.cache()` so Layout, Page, and parallel actions share one auth check per render.
- **Parallel Independent Queries**: Batch independent DB read queries (`count`, `rows`, `filterOptions`, `lastLog`) using `Promise.all`.
- **Safe URL Pagination & Top-N Pushdown**: Always parse `page`/`pageSize` with `parsePaginationParams` (`Number.isFinite`). For `UNION ALL` pagination across large tables (`hasil-rekon`), push filters and `ORDER BY ... LIMIT (offset + pageSize)` into every branch before outer sorting.
- **Keep-Alive & Live Bridge Health**: High-volume external sync workers (e.g., `scripts/sync-scmt-nte.py`) must reuse persistent HTTP/HTTPS keep-alive connections (`http.client.HTTPSConnection`), and Lensa/K-PRO workers must determine concurrency (`warehousePoolSize`) from live `checkWinSyncBridgeHealth().online` rather than static env presence.
