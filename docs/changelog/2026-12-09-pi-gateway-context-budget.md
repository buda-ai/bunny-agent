# Pi gateway context budgets

Pi runs can take a trusted gateway input ceiling in
`BUNNY_PI_MAX_INPUT_TOKENS`. The effective ceiling is bounded by the model's
Pi context window. Automatic compaction keeps headroom for the next request
and uses a byte-based estimate for messages that have no provider usage yet,
including newly returned tool results. Pi keeps its original compact-and-retry
behavior for recognizable gateway overflow errors.

Compaction logs include the route ceiling, reason, outcome and available
before-and-after token estimates. Callers can supply `BUNNY_PI_RUN_ID` in the
run environment to correlate these logs with the Pi session ID.
