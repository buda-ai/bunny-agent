# Pi client-side tool search for Chat Completions

The Pi runner can defer configured HTTP and module tool references behind a
standard `discover_tools` function on Chat Completions and Anthropic
Messages routes. This allows gateways without a native hosted search
operation to expose tool groups on demand.

The host can pass `BUNNY_TOOL_SEARCH` in the runner request environment with
the selected model ID, base URL, and namespace definitions. The runner
checks the model and base URL against the selected route. An OpenAI
Responses model with tool search capability uses hosted discovery on the
official OpenAI endpoint or an upstream marked `hostedResponses: true`.
Client discovery intersects each namespace with the available tool
references and the existing allowlist.

Calling `discover_tools` with a namespace activates its tools for the next
model request. Ordinary tool execution and approval apply to those tools.
Resuming with the same route and catalog restores previously loaded groups
from successful discovery results in the saved session history.
