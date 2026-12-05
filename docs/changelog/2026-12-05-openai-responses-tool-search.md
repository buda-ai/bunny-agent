# OpenAI Responses hosted tool search

The Pi runner can defer selected function tools on an explicitly configured
OpenAI Responses route. The existing tool registry and permission checks still
control which functions are available and executable.

Set `BUNNY_OPENAI_TOOL_SEARCH` to a JSON object with the exact routed model ID,
base URL, and namespace assignments. An example configuration is:

```json
{
  "model": "gpt-6.2-sol",
  "baseUrl": "https://api.openai.com/v1",
  "namespaces": [
    {
      "name": "library",
      "description": "Look up records in the library",
      "tools": ["lookup_library_record"]
    }
  ]
}
```

Tool names refer to functions already exposed by Pi. Keep frequently called
functions and functions referenced by name in system instructions outside the
deferred groups. The Pi session retains the provider search items needed for
stateless continuation on the configured route.
