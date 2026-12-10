# Privacy and support

This page describes what the desktop **Alan’s Workspace** app stores and contacts today. It is about the Mac and Windows desktop app, not the optional Companion CLI or iOS.

The app has no analytics endpoint and no crash-report upload in its code. That does not mean network use is anonymous: every service the app or one of its embedded pages contacts can see ordinary connection metadata such as your IP address and time of use.

## Where data is stored

The app forces its data directory to the compatibility name `Hermes Workspace`:

- macOS: `~/Library/Application Support/Hermes Workspace`
- Windows: `%APPDATA%\Hermes Workspace`

You can open this folder from **Settings → Connections → This computer → Connector details → Open app data**. It is not an encrypted vault: only the specific secret fields named below use `safeStorage`; conversation caches, settings, recordings, logs and much browser storage are ordinary files under your operating-system account.

Important contents include:

| Data | Where | What it is for |
| --- | --- | --- |
| Settings and state | `preferences.json` | Bot order and visibility, saved SSH addresses, update channel, saved browser tab addresses and titles, download metadata, avatar choices, onboarding state and update reports. Session-only browser and Telegram cookies may be stored here only encrypted with `safeStorage`; they are never written as plaintext fallback. |
| Loopback connector credential | `connection.json` | The local browser API URL and bearer token. It is private to the human/broker OS user; do not copy it into agent configuration or issue reports. |
| Per-bot connector credentials | `bot-credentials.json` | Identity-bound credentials exported for separate broker or bot OS users. |
| Hermes Desktop connection | `hermes-gateway.json` | Backend address, profile and selected conversation. Refresh, access and loopback tokens are encrypted with Electron `safeStorage` when system secure storage is available. |
| Native chat connection | `native-chat.json` | Native chat address, profile, recent sessions and API key. The API key is encrypted with `safeStorage` when available. |
| Native chat copies | `native-chat-cache/` | Local copies of conversation messages so threads open quickly. Files are private, total cache is capped at 32 MB, and older cache files are dropped first. |
| Unsent native chat messages | `native-chat-queue/` | Messages typed while Hermes was unreachable. They are written before a send is acknowledged so a restart does not silently lose them. |
| Browser and Telegram site data | Chromium partition storage inside the app data folder | Cookies, cache and site storage for `persist:browser`, `persist:telegram` and `persist:hermes-webapp`. Telegram Web’s local state is part of that browser storage. |
| Browser extensions | `browser-extensions/` and `chrome-web-store/` | Installed extension files and metadata. |
| Recordings you start | `recordings/` | Browser recordings saved locally until you delete them in Settings. |
| Main-process log | `logs/main.log` plus one rotated `main.log.old` | Diagnostic entries. Each active file is capped at about 1 MB and written user-private. |
| Connector copy | `connector/` | A copy left by older setup. Current setup can remove it when the bundled connector is available. |

Downloaded files are ordinary files in the folder chosen by the browser save flow, normally the operating system Downloads folder. A Telegram PDF opens automatically only when it really is inside Downloads. The app keeps download metadata in preferences, capped at 50 entries.

## How credentials are stored

Electron `safeStorage` uses the operating system’s secure storage where available. The app uses it for:

- Hermes Desktop refresh, access and loopback tokens.
- The native chat API key.
- A hosted-computer claim session, for a computer claimed before hosted setup was withdrawn.
- Session-only browser and Telegram cookies.

When secure storage is unavailable, the Hermes token and native chat key are kept only in memory for that app run. The app does not write them as plaintext. If a session-cookie keychain call cannot be completed, the app leaves the saved sign-ins alone rather than replacing them with partial data.

Settings drafts keep server addresses and usernames, but not keys and passwords. A pasted Anthropic API key or Telegram bot token is sent over SSH to your own server during onboarding; it is not saved in the desktop preferences file.


## Recordings

A recording starts only when you press Record on a tab you control. It saves clicks, typed fields, choices, submits and page changes as steps. Up to 20 recordings and 500 steps per recording are kept.

Password, hidden, card, one-time-code and similarly identified secret fields are redacted. URL query strings and fragments are removed, and long opaque path segments are replaced with `[redacted]`. Typed text in other fields can still be personal or confidential, so review a recording before sharing it.

A recording is local until you choose which bots it is shared with in Settings. Only those bots can read it through the connector. Deleting it in Settings removes the local recording file.

## What leaves the machine

The app itself contacts these services. The optional source-build mode of the install scripts can additionally download Node.js from `nodejs.org`; the packaged app does not use that endpoint at runtime:

| Host | When | What is sent |
| --- | --- | --- |
| `api.github.com` | Startup, periodic update checks, installer/update version checks | Release-list requests for `capthvnsen/alans-way`. No account token or app inventory is added by the app. |
| `github.com` | Downloading an update or installer asset; opening release notes or other links you choose | Release asset download requests. Update downloads come from the release tag the app selected. |
| `web.telegram.org` | Whenever Telegram is shown or running in the left pane | Telegram Web loads and uses your Telegram sign-in, chats, messages and media under Telegram’s own service. |
| `api.telegram.org` | Bot-token validation during onboarding | The pasted bot token in Telegram’s `getMe` API address. Bot creation with @BotFather itself happens inside Telegram Web, not through this API endpoint. |
| `openalan.com` | Only for the hosted-computer claim/status flow of a previously claimed computer, or links you open | A claim token and random install ID when you paste or open a claim code; the saved session token when polling hosted computer status. Opening download, migration, support or guide links is a normal browser request. |
| `tailscale.com` | When you choose the onboarding **Install Tailscale** link | A normal browser request for the download page. |
| `discord.gg` | When you choose a support/Discord link | A normal browser request to open the invite. |
| `chromewebstore.google.com` | When you browse or install browser extensions | Extension pages and downloads are handled by Chromium and the extension-store integration. Chromium or the store integration can use related Google service endpoints to complete an install. Each extension can have its own network behavior after you install it. |
| `www.google.com` | When you type a search rather than a URL into the browser address field | The search query you typed. |
| Your own Hermes server or VM | Sign-in, chat, SSH setup, browser control, updates and file transfer you request | Hermes authentication and chat traffic, SSH commands, browser tab state/actions, update commands, and server logs or reports needed for the feature you used. The address is the one you configured. |
| Sites you or your bots open | Browser use | Whatever the page itself sends and receives. The app browser is Chromium; pages can use network, cookies, camera or microphone only within the permissions you grant. |

SSH traffic to your server includes the remote commands needed for setup, checks, updates and the browser broker. The VM browser and update paths use `StrictHostKeyChecking=yes`. First-run setup and loopback SSH tunnels currently use `StrictHostKeyChecking=accept-new`, which trusts a new host key on first use; they still reject a changed key. Do not disable host-key checking to work around a connection error.

When a VM browser connection is configured and reachable, agent-controlled browser tabs are mirrored to that VM so work can continue if this computer sleeps. The mirror carries the page address, title, scroll position and eligible text drafts. Draft capture is limited to ordinary text-like fields, at most 30 fields and 20,000 characters; password fields and fields whose hints mention passwords, secrets, tokens, one-time codes or card data are skipped. The full page address can include its query string.

**Carry sign-ins when a task moves to the VM** is on by default. When it is on, the page’s own cookies (including session cookies) can also travel over SSH to that VM. Passwords, site storage such as localStorage and IndexedDB, partitioned cookies and the page’s memory do not move. Cookies cross only when SSH resolves the destination to a Tailscale address. Turn the setting off to stop cookies moving; the page address, title, scroll position and eligible drafts are still part of the VM mirror while that VM browser connection is used.

Your bots can read and act in browser tabs assigned to them. Recordings you explicitly share with a bot become available to that bot through the local connector. Browser pages themselves can contact any service their content uses.

## What the app does not send itself

The desktop app code does not include:

- an analytics or product-metrics upload;
- a crash-report upload;
- a vendor telemetry endpoint;
- a plaintext fallback for Hermes tokens, native chat keys or session-only browser sign-ins.

It does not move browser passwords, localStorage, IndexedDB, partitioned cookies or page memory during VM handoff.

These statements are about the app’s own code. Telegram, websites, extensions, your Hermes server and your model provider have their own data handling.

## Logs and support reports

`logs/main.log` is append-only diagnostic output. Before writing, the app redacts common credential shapes, including private keys, values after token/password/key-like names, bearer headers, bot tokens, API keys, URL credentials and URL query strings. It keeps one rotated old file. Older logs created before redaction are made user-private on the first write, but they may still contain secrets.

**Copy report** builds a report only when you choose it. It contains:

- app version, platform, architecture, OS version and whether the Mac build is signed;
- your saved server SSH address and this computer’s SSH address;
- Check setup findings and the server doctor report when available;
- the last 100 lines of the redacted app log.

The report is copied to your clipboard, not uploaded. Read it before pasting. Remove machine addresses or anything else you do not want to share. Never post private keys, tokens, connection files, raw session databases, transcripts or unredacted logs.

To delete logs, quit the app and delete `logs/main.log` and `logs/main.log.old` inside the app data folder. Deleting the whole app data folder removes logs together with settings, sign-ins and caches.

## Remove all data

1. Quit Alan’s Workspace. On Windows, choose **Quit** from the system tray if closing the window only hid it.
2. Remove the installed program:
   - macOS: move `/Applications/alans-way-localapp.app` to the Trash.
   - Windows: uninstall `alans-way-localapp` from Windows Settings or run its uninstaller.
3. Delete the app data folder:
   - macOS: `~/Library/Application Support/Hermes Workspace`
   - Windows: `%APPDATA%\Hermes Workspace`
4. If you used a source-build installer, remove its optional checkout and private build tools too:
   - macOS: `~/alans-way` and `~/.alans-way`
   - Windows: `%USERPROFILE%\alans-way` and `%USERPROFILE%\.alans-way`

This does not delete data already sent to Telegram, websites, GitHub, openalan.com, your Hermes server, your model provider or extensions. Remove server-side Hermes data separately if you want that gone too.

## Get help

- In the app: **Settings → Updates & help → Check setup**, then **Copy report** if you need to paste details.
- Community/support: [Discord](https://discord.gg/jBQCPUsVE) (also linked inside Settings).
- Non-sensitive bugs: [GitHub issues](https://github.com/capthvnsen/alans-way/issues) using synthetic examples.
- Security vulnerabilities: follow [SECURITY.md](../SECURITY.md). Use GitHub private vulnerability reporting when it is enabled. If it is unavailable, open a minimal issue asking for a private channel and include no exploit details, keys, raw logs, machine addresses or transcripts.
