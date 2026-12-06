# Instructions for AI agents

You were probably given this repository's link and asked to set up Antigravity in Chrome for your user. Follow these steps. Two steps can only be done by the human; ask them and wait.

## 1. Check the requirements

- Windows 10 or 11. Stop if the user is on another OS: this tool is Windows only.
- Node.js 18 or later: run `node --version`. If it is missing or older, ask the user to install the LTS version from https://nodejs.org/ and to open a new terminal. Do not download installers yourself.
- Google Chrome, Microsoft Edge or Brave, and Google Antigravity.

## 2. Get the files

Ask the user where to keep the folder if they have no preference; it must not be moved afterwards.

```powershell
git clone https://github.com/zarame-cloud/antigravity-in-chrome.git
cd antigravity-in-chrome
```

## 3. Run the installer

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

- It needs no administrator rights.
- It edits Antigravity's `mcp_config.json` (global location `%USERPROFILE%\.gemini\config\mcp_config.json`) after saving a backup next to it. If the user does not want that file edited automatically, pass `-NoMcpConfig` and show them the entry to add instead:

  ```json
  "agy-chrome": { "command": "<path to node.exe>", "args": ["<folder>\\mcp-server\\server.mjs"] }
  ```

- It also copies a small Antigravity plugin to `%USERPROFILE%\.gemini\config\plugins\antigravity-in-chrome`. Its rules tell you to use `agy-chrome` instead of the built-in `browser` subagent. Pass `-NoPlugin` if the user does not want it.
- If it fails, show the user the error. Do not work around it by editing the registry or browser settings yourself.

## 4. Ask the human to load the extension (you cannot do this)

Tell the user:

> Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`), turn on **Developer mode**, click **Load unpacked**, and select the `extension` folder inside the folder you cloned. Keep Developer mode on.

Give them the full path of the `extension` folder, which `install.ps1` prints at the end.

## 5. Ask the human to restart Antigravity

The new `agy-chrome` server and the plugin's rules are loaded after the user restarts Antigravity.

## 6. Verify

Use the `agy-chrome` tools: `list_pages`, then `new_page` with `https://example.com/`, then `take_snapshot`, `close_page` and `end_session`. Tell the user what happened. A cyan tab group named "Antigravity in Chrome" and a debugging bar in the browser should appear.

## Do not

- Do not use `--remote-debugging-port`, `--load-extension`, browser policies or any other way to load the extension or control the browser.
- Do not use Antigravity's built-in `browser` subagent or `chrome_devtools` for the user's browser. They ask for access to the whole browser through remote debugging.
- Do not open network ports or WebSocket servers for this tool.
- Do not edit the Windows registry by hand. `install.ps1` and `uninstall.ps1` handle it.

## Using the tools afterwards

The `agy-chrome` MCP server sends its rules to you in its instructions. In short: work only in the "Antigravity in Chrome" tab group, prefer background tabs, call `end_session` when you are done, and if the user presses the stop button or closes a tab, do not retry or reopen it; ask the user.
