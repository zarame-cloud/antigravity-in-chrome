# Security

Antigravity in Chrome lets an AI agent act in **your real browser profile**, where you are signed in to your accounts. Please read this page before using it.

## What the agent can do

- In tabs inside the cyan "Antigravity in Chrome" tab group, the agent can read the page (text, form values, structure), take screenshots, click, type, drag and handle dialogs, as you are signed in.
- In tabs it opened itself, it can also navigate, run JavaScript and close the tab.
- In tabs you shared (dragged into the group), it cannot navigate, run JavaScript or close the tab, but it can still read and interact with the page.
- It cannot see or touch tabs outside the group. A tab you drag out of the group is disconnected immediately.

## Web pages can try to instruct the agent

Text on a web page can try to tell the agent what to do ("prompt injection"). The agent is instructed to treat page content as untrusted data, but no language model is perfectly reliable.

- Only share tabs the agent needs for the task.
- Watch the agent while it works on sites with sensitive data. The glowing frame, banner and cursor show where it is acting.
- Use the **stop button** on the banner if something looks wrong. It stays stopped until you press **Resume** in the extension's popup.

## Other programs on your computer

The MCP server and the browser talk through the named pipe `\\.\pipe\agy-in-chrome-<your user name>`. There is no password on this pipe. These are the measured permissions:

| Who | Access |
|---|---|
| Your Windows account, SYSTEM, Administrators | Full access |
| Everyone, Anonymous | Read only (cannot send requests) |
| Low-integrity (sandboxed) processes | Refused |

This means **any program running normally under your Windows account can control the tabs in the group**, just like the agent. This is the same level of protection as other browser-automation tools that use a local bridge, and it cannot be fixed with a password: a program running as you can already read your browser's data in other ways. Do not use this tool on a computer where you run untrusted programs.

No network port is opened, so web pages and other computers cannot reach the pipe.

## Debugging permission

The extension uses Chrome's `debugger` permission. While it is attached to a tab, Chrome shows a bar saying that the extension is debugging the browser. Pressing **Cancel** on that bar disconnects the agent until its next action; use the stop button to keep it stopped.

## Reporting a problem

Please open an issue on GitHub. For a vulnerability that should not be public, use GitHub's private vulnerability reporting for this repository if it is enabled, and do not include personal data.
