# Pi client-side tool search

The Pi runner uses the built-in tool search extension to defer configured
HTTP and module tool references on Chat Completions and Anthropic Messages.

The host passes the selected model, base URL, and tool groups in the runner
request. OpenAI Responses models use hosted tool search on the official
endpoint or a gateway that the host marks as compatible.

For client-side search, Bunny assigns a namespace and deferred exposure to
configured tools already in the request's allowlist. Pi searches and activates
individual matches. Bunny initializes the tool loadout from the saved Pi
transcript and the current allowlist. The runner's ordinary tool execution
and approval rules apply to the activated tools.
