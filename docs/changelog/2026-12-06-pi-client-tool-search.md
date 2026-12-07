# Pi client-side tool search

The Pi runner uses the built-in tool search extension to defer configured
HTTP and module tool references on OpenAI Responses, Chat Completions, and
Anthropic Messages. The host supplies tool namespaces in the runner request through
`BUNNY_TOOL_SEARCH`. Bunny uses the resolved model protocol to determine
whether the runner can enable discovery.

Bunny marks authorized tools in those namespaces as deferred. Pi searches
the available tools and activates matching definitions for the next model
request. Bunny restores the active loadout using the saved Pi transcript
and the current allowlist. The runner applies its existing tool execution
and approval rules.
