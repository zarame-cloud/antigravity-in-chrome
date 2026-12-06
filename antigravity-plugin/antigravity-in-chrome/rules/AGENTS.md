# Antigravity in Chrome: browser routing rules

These rules come from the Antigravity in Chrome plugin. They apply whenever a task needs a web browser.

- Use the `agy-chrome` MCP server for every browser task, including public pages that need no sign-in. It works only inside the "Antigravity in Chrome" tab group of the user's Chrome, Edge or Brave.
- Do not invoke the built-in `browser` subagent (`invoke_subagent` with `TypeName: "browser"`) unless the user explicitly asks for Antigravity's built-in browser by name. It cannot use `agy-chrome`. It connects through `chrome_devtools` and Chrome's remote debugging (`chrome://inspect/#remote-debugging`) and asks the user for access to the whole browser.
- Do not control the user's browser with `chrome_devtools`, `--remote-debugging-port`, `--browser-url` or `npx chrome-devtools-mcp`.
- To keep a long browsing task out of your own context, delegate it to a subagent that can use MCP tools (`define_subagent` with `EnableMCPTools: true`, or `TypeName: "self"`) and tell it to use `agy-chrome`.
- If `agy-chrome` says the browser is not connected, do not switch to another browser tool. Ask the user to check that the browser is running and that the Antigravity in Chrome extension is enabled.
- For general facts that need no page interaction, prefer web search over opening a browser.
- If the user pressed the stop button, or closed a tab you were using, do not retry and do not reopen the page. Ask the user what to do.
