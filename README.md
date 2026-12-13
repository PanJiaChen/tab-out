# Tab Out

**Find the tab you need. Clear the ones you’re done with.**

Tab Out replaces Chrome’s new tab page with a live view of your tabs across windows. Browse by site, type a few words to search, or put inactive tabs to sleep without closing them. Everything runs locally in Chrome.

![Tab Out showing 29 tabs across eight sites, with search and system memory in the header](docs/assets/tab-out-dashboard-preview.png)

## Install or update

1. Clone the repository with `git clone https://github.com/PanJiaChen/tab-out.git`.
2. Open `chrome://extensions` in Chrome and enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder inside the repository.
4. Open a new tab.

Already installed? Run `git pull --ff-only` from your checkout of `main`, click **Reload** on the Tab Out card in `chrome://extensions`, then open a new tab. Keep the same extension folder so Chrome can reuse your local data.

## What’s new in 2.0

The dashboard now follows changes across windows. Switch between **All tabs**, **Review**, **Duplicates**, **Sleeping**, and **Saved** without losing your search. Cleanup checks each target again before acting, and you can undo several recent actions in sequence.

### Find a tab across windows

Press **⌘ K** on macOS or **Ctrl K** on Windows and Linux. Search by title, domain, or URL. For example, `launch` finds the plan, the design mockups, and the issue tracking the work, even when they live on different sites.

![Eight results for launch with matching words highlighted and the first result selected](docs/assets/tab-out-search-preview.png)

| Shortcut | Action |
| --- | --- |
| ↑ / ↓ | Move through matches |
| Enter | Switch to the selected tab or open a saved link |
| Esc | Clear the search and return to the current view |

Exact titles rank first. Recent visits break ties between equally relevant tabs. Hover over a title or focus it with the keyboard to preview the title and URL path. The preview omits credentials, query strings, and fragments.

Prefer browsing? **All tabs** shows six distinct URLs per card. Expand a card to see the rest. Click a copy count like **(2x)** to see each tab’s window and position.

### Review before closing

**Review** lists extra copies first, then pages last visited at least seven days ago. Expand **Extra copy** to see which tab will stay open. Choose **Keep for 30 days** to hide that URL from suggestions while leaving its tabs open.

![Review comparing two copies of the launch checklist and identifying the one that stays open](docs/assets/tab-out-review-preview.png)

**Duplicates** counts all tabs that share a URL. Cleanup buttons count only the copies eligible for removal. In the example above, six tabs form three pairs, so Review suggests three closures.

Duplicate cleanup leaves active tabs in every window, pinned tabs, and tabs playing audio open. It skips tabs that are navigating. When no copy is protected, the most recently visited copy stays open by default. You can still close a specific tab with **×** or a middle click.

### Free memory and save work

- **Sleep** puts eligible inactive tabs to sleep for one site or across all windows. Chrome reloads a sleeping tab when you return. If Chrome skips a tab, you can retry it.
- **System memory** shows usage across your device. It refreshes when you return to the dashboard and after Sleep. Other apps can affect the reported change.
- **Save & close** stores the link in **Saved** before closing the tab. Check off a saved link to move it to the searchable archive.
- **Undo** reverses recent closes, duplicate cleanups, saves with a close, and Keep actions, newest first. Each action has its own 10-second window on the current dashboard. A batch counts as one action. Reopening a URL cannot recover unsaved edits or the page’s previous state.

## Privacy and development

Tab Out is a Manifest V3 extension. It reads open tabs and system memory through Chrome APIs and stores saved links and Review preferences in `chrome.storage.local`. It requires no account, backend, or Node.js process. The screenshots use sample tabs in an isolated Chrome profile.

To run the development tests with Node.js 24, use the following commands from the repository root.

```sh
npm ci
npm test
```

The test suite uses Vitest, jsdom, and Testing Library.

## License

[MIT](LICENSE)
