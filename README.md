# Tab Out

**Keep tabs on your tabs.**

Tab Out is a Chrome extension that replaces your new tab page with a dashboard of everything you have open. Tabs are grouped by domain, with homepages (Gmail, X, LinkedIn, etc.) pulled into their own group. Sleep inactive tabs to free memory without closing your work, and close individual tabs with a satisfying swoosh + confetti.

![Tab Out dashboard preview](docs/assets/tab-out-dashboard-preview.png)

No server. No account. No external API calls. Just a Chrome extension.

---

## Install with a coding agent

Send your coding agent (Claude Code, Codex, etc.) this repo and say **"install this"**:

```
https://github.com/PanJiaChen/tab-out
```

The agent will walk you through it. Takes about 1 minute.

---

## Features

- **See all your tabs at a glance** on a clean grid, grouped by domain. Changes in other windows appear automatically while the dashboard is visible. Switching back refreshes the list.
- **Find a tab** with `⌘K` / `Ctrl+K`. Type words from a title or URL. Exact titles come first, followed by partial titles, domains and URLs. Recently visited tabs come first among equally relevant matches. Matching text is highlighted. Use `↑` / `↓` to choose a result, then press `Enter` to switch to that tab or open a saved link. Press `Esc` to clear the search.
- **Homepages group** pulls Gmail inbox, X home, YouTube, LinkedIn, GitHub homepages into one card
- **Free memory without closing work** by sleeping eligible inactive tabs. If Chrome declines a request, you can try again for the tabs that stayed awake.
- **Check system memory** in the header. The snapshot refreshes when you return to Tab Out or click refresh. After Sleep, a brief message shows the change in available memory across your device. Other apps can affect it.
- **Close a tab** with the × button or a middle click on its title.
- **Undo recent actions** one at a time, newest first. Each close, Save & close, Keep or duplicate cleanup has its own 10-second window on this dashboard. A batch counts as one action. Undo reopens the URLs in the background. Unsaved form edits and page state may be lost.
- **Review** shows extra copies first, then tabs last opened at least seven days ago. Filter suggestions by reason or search by title or URL. Expand **Extra copy** to check which window and tab will stay open. **Keep for 30 days** leaves the page open and hides every copy of its URL from Review. You can undo Keep within 10 seconds.
- **Inspect duplicates** by clicking the `(2x)` badge to see each copy's window and tab position. Select a copy to jump to it, or clean up a whole group in one click. Cleanup keeps active tabs in every window, pinned tabs and tabs playing audio. Otherwise it keeps the most recently visited copy by default.
- **Tab status indicators** show active/background/sleeping states with compact hoverable bars
- **Preview a tab** by pausing over its title or focusing it with Tab. The preview shows the original title and URL path. Press Esc to dismiss it.
- **Click any tab to jump to it** across windows, no new tab opened
- **Save for later** moves a tab to Saved and closes it. Check it off to move it to the searchable archive.
- **Localhost grouping** shows port numbers next to each tab so you can tell your vibe coding projects apart
- **Expandable groups** show six distinct URLs at a time. Expand a card to see the rest and collapse it again when you're done.
- **100% local** your data never leaves your machine
- **Pure Chrome extension runtime** no server or Node.js process needed after loading the extension

---

## Manual Setup

**1. Clone the repo**

```bash
git clone https://github.com/PanJiaChen/tab-out.git
```

**2. Load the Chrome extension**

1. Open Chrome and go to `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Navigate to the `extension/` folder inside the cloned repo and select it

**3. Open a new tab**

You'll see Tab Out.

---

## How it works

```
You open a new tab
  -> Tab Out shows your open tabs grouped by domain
  -> Homepages (Gmail, X, etc.) get their own group at the top
  -> Click any tab title to jump to it
  -> Sleep eligible inactive tabs to free memory without closing them
  -> Close individual tabs you're done with (swoosh + confetti)
  -> Save tabs for later before closing them
```

Everything runs inside the Chrome extension. No external server, no API calls, no data sent anywhere. Saved tabs are stored in `chrome.storage.local`. The npm tooling in this repo is only for development tests.

---

## Tech stack

| What | How |
|------|-----|
| Extension | Chrome Manifest V3 |
| Storage | chrome.storage.local |
| System memory snapshot | chrome.system.memory |
| Sound | Web Audio API (synthesized, no files) |
| Animations | CSS transitions + JS confetti particles |
| Tests | Vitest + jsdom + Testing Library |

---

## License

MIT

---
