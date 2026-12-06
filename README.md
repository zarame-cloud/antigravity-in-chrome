

https://github.com/user-attachments/assets/800fa44b-d6ea-4229-9639-b533f3335997

<p align="center"><img src="assets/icon.svg" width="96" height="96" alt=""></p>

<h1 align="center">Antigravity in Chrome</h1>

<p align="center">Let the agent in Google Antigravity work in your everyday Chrome — only inside one tab group.</p>

<p align="center"><a href="README.ja.md">日本語</a></p>

---

Antigravity in Chrome connects the agent in **Google Antigravity™** to the Chrome™ browser you already use, with your sign-ins and extensions. The agent can open pages, read them, click, type and take screenshots, but **only in the tabs inside the cyan tab group named "Antigravity in Chrome"**. Tabs outside that group are invisible to it.

It works without `--remote-debugging-port` and without opening any network port. The browser and the agent talk through Chrome's Native Messaging and a named pipe that only your Windows account can open.

## Features

- **Tab-group boundary** — the agent sees and controls only the tabs in its group. Drag a tab out of the group and the agent loses it immediately.
- **Your tabs stay yours** — you can share one of your tabs by dragging it into the group. The agent can read and use it, but cannot close it, navigate it away or run scripts in it.
- **You can see what it does** — while it works, the page gets a glowing frame, a banner and an animated cursor that shows where it hovers, clicks and drags. None of this appears in the agent's screenshots.
- **Stop button** — the banner has a stop button. Pressing it disconnects the agent and refuses every further request until you press **Resume** in the extension's popup.
- **Background tabs** — the agent works in background tabs and does not steal the tab you are looking at.
- **Chrome, Edge and Brave** — works in all three (one browser at a time).

## Requirements

- Windows 10 or 11
- Google Chrome, Microsoft Edge or Brave
- [Node.js](https://nodejs.org/) 18 or later (LTS recommended)
- [Google Antigravity](https://antigravity.google/)

## Install

1. **Get the files** into a folder you will keep (do not move it later):

   ```powershell
   git clone https://github.com/zarame-cloud/antigravity-in-chrome.git
   cd antigravity-in-chrome
   ```

   Or download the ZIP from GitHub and extract it.

2. **Run the installer** (no administrator rights needed):

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1
   ```

   It installs the dependencies, registers the Native Messaging host for Chrome, Edge and Brave, and adds an `agy-chrome` server to Antigravity's `mcp_config.json` (a backup of that file is saved next to it). It also installs a small Antigravity plugin that tells the agent to use `agy-chrome` for browser tasks instead of Antigravity's built-in browser subagent. Add `-NoMcpConfig` if you prefer to edit `mcp_config.json` yourself, or `-NoPlugin` to skip the plugin.

3. **Load the extension** — open `chrome://extensions` (or `edge://extensions`, `brave://extensions`), turn on **Developer mode**, click **Load unpacked** and choose the `extension` folder. Keep Developer mode on; Chrome disables unpacked extensions when it is off.

4. **Restart Antigravity** so it loads the MCP server and the plugin.

5. **Try it** — ask the agent: *"Open example.com in Chrome and tell me the page title."* A cyan tab group appears, Chrome shows a bar saying that the extension is debugging the browser, and the page gets the glowing frame.

## Using it

- **Tabs the agent opens** go into the "Antigravity in Chrome" group, usually in the background.
- **To show the agent one of your tabs**, drag it into the group (or use the button in the extension's popup). Drag it out again to take it back.
- **When the agent finishes**, it disconnects. It also disconnects after 5 minutes without activity. The frame, the banner and Chrome's debugging bar then disappear.
- **Stop vs. Cancel**
  - The **stop button on the banner** stops the agent until you press **Resume** in the extension's popup.
  - **Cancel** on Chrome's debugging bar only disconnects for now; the agent reconnects on its next action.
- **If you close a tab the agent was using**, the agent is told that the tab was closed outside its control and is asked not to reopen it but to ask you why. It is not told the page's address or title.

## Update

```powershell
git pull
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Then press the reload button of the extension in `chrome://extensions` and restart Antigravity.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
```

Then remove the extension from `chrome://extensions` (and Edge or Brave if you used them) and restart Antigravity.

## Troubleshooting

| What you see | What to do |
|---|---|
| The agent says *"Chrome is not connected"* | Make sure the browser is running, the extension is enabled and Developer mode is on. If you moved the folder or reinstalled Node.js, run `install.ps1` again. |
| The extension's popup says another browser is connected | Only one browser can be connected at a time. Close the other browser completely. |
| The agent reaches the wrong browser, or says no browser window is available | Edge and Chrome can keep running in the background with no window (Edge: *Startup boost* and *Continue running background extensions and apps when Edge is closed*; Chrome: *Continue running background apps when Google Chrome is closed*). If the extension is installed in that browser too, it may hold the connection. Turn those settings off, or remove the extension from the browser you do not use. |
| `install.ps1` cannot be run | Start it exactly as shown above (`powershell -ExecutionPolicy Bypass -File .\install.ps1`). |
| Screenshots fail or are slow | Chrome stops drawing windows that are minimized or completely covered. Bring the window into view, or let the agent use the text snapshot instead. |

## Security

The agent acts in your real browser profile, where you are signed in. Read [SECURITY.md](SECURITY.md) before you use it, in particular the parts about web pages that try to instruct the agent and about other programs running under your Windows account.

Antigravity's built-in browser subagent connects through Chrome's remote debugging and asks for access to your whole browser. The plugin tells the agent not to use it, but if you never need it, also turn off remote debugging at `chrome://inspect/#remote-debugging`. Antigravity in Chrome does not use remote debugging, so it keeps working.

## Limitations

- Windows only.
- One browser at a time.
- The banner and the extension's popup are in Japanese.

## License

MIT — see [LICENSE](LICENSE). Third-party notices are in [NOTICE](NOTICE).

Google, Google Chrome, Chrome and Google Antigravity are trademarks of Google LLC. This is an independent community project and is not affiliated with, sponsored by or endorsed by Google.
