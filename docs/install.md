# Install and connect

This guide installs **Alan’s Workspace** on macOS or Windows and connects it to a Hermes agent on your own server.

The product family is **Open Alan**. The desktop component is **Alan’s Workspace**; its package and installer names are `alans-way-localapp` and `OpenAlan-*`.

The source is MIT licensed. The built app includes one GPL-3.0 component, so the app as distributed falls under GPL-3.0; see [licensing](licensing.md).

## Before you start

You need what the first screen asks for. This release connects only to a server you control; there is no hosted-computer option in setup.

> **Before you start**<br>
> You need this before setup can connect this computer.<br>
> Your own Hermes server: a computer already running Hermes that you can reach over SSH at its Tailscale IP address. Read the setup steps · Use my own server

For the own-server path, that means:

1. A Hermes server you can reach with SSH over your Tailscale network.
2. Permission to use that SSH account non-interactively. The app runs `ssh` with `BatchMode=yes`; it cannot type a password for you.
3. A Telegram account on your phone. The first screen uses Telegram’s official QR or phone sign-in.
4. A Mac with Apple Silicon for the published Mac release, or 64-bit Windows for the published Windows installer.

Use a literal Tailscale IP address in the SSH address when the app asks for one, in the form `user@<tailscale-ip>`. Do not use a real address in notes or screenshots you share.

To find the address, run `tailscale ip -4` on the server. A Tailscale IP always works. A `.ts.net` machine name works only while strict tailnet mode (`HERMES_WORKSPACE_REQUIRE_TAILNET=1`) is off, which is the default.

## Install on macOS

The published Mac release is an Apple Silicon (`arm64`) build. The bundle installs as `/Applications/alans-way-localapp.app`.

### Recommended: checksum, signature and notarization checked

Open Terminal and run:

```sh
curl -fsSL https://openalan.com/install-mac | sh
```

The script:

1. Downloads the latest stable `OpenAlan-mac.dmg` and `OpenAlan-mac.dmg.sha512` from GitHub.
2. Compares the SHA-512 checksum.
3. Checks the bundle identifier `app.alans-way.localapp`.
4. Verifies the macOS signature and pins the publisher team `8GAN9UP93W`.
5. Checks the stapled notarization ticket or Gatekeeper assessment.
6. Replaces `/Applications/alans-way-localapp.app` by renaming the old bundle aside first, so a failed install does not delete the working copy.
7. Opens the app and waits up to 30 seconds for its local browser API.

Success ends with a line like:

```text
install-mac: running — local browser API answers (<host> <version>)
```

The exact host and version depend on your installation.

On an Intel Mac there is no published release asset. The same script prints `No published Mac release is available for this Mac` and builds from source instead. Intel builds are not the published, verified release path.

### Direct download

You can instead open <https://openalan.com/download/mac>, open `OpenAlan-mac.dmg`, and copy `alans-way-localapp.app` into `/Applications`.

The direct download does not perform the install script’s checks for you. The install script is the safer path.

### What macOS may say

A signed and notarized app downloaded from the internet can still show a first-open confirmation such as `“alans-way-localapp” is an app downloaded from the internet. Are you sure you want to open it?` Choose **Open**.

If macOS says the developer cannot be verified, or that Apple could not check the app for malicious software, stop. Do not bypass that warning for a downloaded release. The release workflow is set up to sign and notarize the Mac build when the maintainer signing secrets are present, and the install script refuses an app that fails signature, publisher or notarization checks. Re-download with the install script; if the same thing happens, treat it as a release problem.

## Install on Windows

The published Windows installer is `OpenAlan-windows-setup.exe` for 64-bit Windows. It installs per user under:

```text
%LOCALAPPDATA%\Programs\alans-way-localapp
```

The current release workflow does not configure an Authenticode signing certificate for Windows, so the installer is unsigned.

### Recommended: checksum checked

From a clone or downloaded copy of this repository, run PowerShell in the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
```

The script:

1. Downloads the latest stable `OpenAlan-windows-setup.exe` and `latest.yml` from GitHub.
2. Reads the installer’s SHA-512 checksum from `latest.yml`.
3. Compares it case-sensitively with the downloaded file.
4. Moves an existing installed app aside first.
5. Runs the installer with `/S /D=<install-folder>`.
6. Restores the previous app if the installer does not complete.
7. Starts the app and waits up to 30 seconds for its local browser API.

Success ends with:

```text
install-windows: running - local browser API answers (<host> <version>)
```

### Direct download

You can instead open <https://openalan.com/download/windows> and run `OpenAlan-windows-setup.exe`.

Because the installer is unsigned, Windows SmartScreen may show `Windows protected your PC`. Before continuing, make sure the file came from the official download link or the project’s GitHub release. Then choose **More info** and **Run anyway**. If the publisher or file name is not what you expected, cancel and use the checksum-checking install script instead.

## First launch and connection

The first screen is headed **Welcome to Alan’s Workspace** and says:

> Three short steps connect your Hermes agent to this computer.

The Telegram pane is on the left.

1. Sign in to Telegram on the left. Scan the QR code with your phone, or use Telegram’s phone-number sign-in. This is Telegram Web’s own sign-in page.
2. If macOS shows **Move to Applications**, choose it. The agent and update paths expect `/Applications/alans-way-localapp.app`.
3. On **Use your own server**, enter the server SSH address and choose **Connect**. The field is labeled **Server SSH address**. Use the account and literal Tailscale IP for the machine that runs Hermes.
4. Wait while the app checks SSH. A successful check moves to **Choose the model login**.
5. Choose the model path the screen offers. If Hermes is already configured, choose **Use the model already on my server** (or **Use the model already set on my server** when none was detected). Otherwise use **Use my Claude subscription** and **Check sign-in**, or paste an Anthropic API key and choose **Save API key**.
6. If your server already has a Telegram bot token, the wizard shows **Continue with your existing bot**. Choose the Hermes profile when asked, enter or pick the **Telegram bot username**, and choose **Open bot chat**.
7. Choose **Copy setup prompt**, paste the prompt into that bot’s chat on the left, and send it.
8. Follow the bot’s replies. The prompt tells it to use the installed Open Alan setup skill. Approve only the steps you expect.
9. Return to the wizard and choose **Done** when the bot reports setup complete.

If you instead choose **Next** on the first screen, the app shows the manual three-step path:

1. **Give your agent this prompt**: copy the prompt and paste it into your Hermes bot’s chat.
2. **Finish the connection**: enter **Agent machine SSH address** and **This Mac’s SSH address** (or **This PC’s SSH address** on Windows), then choose **Check setup**.
3. Choose **Done**.

The manual path expects your bot to send one command for you to run locally and to report the two SSH addresses.

## How to tell it worked

1. The wizard closes after **Done**.
2. Your bot appears in the left chat list.
3. Send the bot a small request such as `Open example.com in the browser`.
4. The bot replies, and the Browser pane opens the page or explains what blocked it.
5. Open **Settings → Updates & help** and choose **Check setup**. Rows are marked with checks, warnings or failures; read any warning or failure row’s fix text.

A successful SSH path check in **Settings → Connections** can say:

```text
Saved SSH path passed. Hermes authentication and bot setup were not checked.
```

That message is narrower than a full **Check setup** run.

## Updates

Alan’s Workspace checks GitHub for a newer release when it starts and then every six hours. The stable channel only offers final `vX.Y.Z` releases.

- On Windows, updates use electron-updater and the files published in `latest.yml`.
- On a Developer ID signed Mac build, updates use electron-updater and `latest-mac.yml`.
- On an unsigned Mac build, the app downloads `OpenAlan-mac.dmg`, verifies `OpenAlan-mac.dmg.sha512`, checks the bundle identifier, swaps the app bundle by rename, and relaunches.
- The app does not downgrade when you switch back from Nightly to Stable. Stable waits for a newer stable version.

Open **Settings → Updates & help** and choose **Check for updates** to request a check. When an update is ready, restart from the update prompt to finish it.

**Update everything** in **Settings → Updates & help** can also update Hermes, the plugin and the browser host on your server before the desktop app. It shows each step and asks before a restart that could cut off a bot working in a tab.

## Uninstall

Uninstalling the program does not by itself remove sign-ins, settings, chat caches, recordings or logs.

### macOS

1. Quit Alan’s Workspace.
2. Move `/Applications/alans-way-localapp.app` to the Trash.
3. To remove all app data too, move this folder to the Trash:

   ```text
   ~/Library/Application Support/Hermes Workspace
   ```

4. If you used the source-build installer and do not need the checkout or private build Node, remove `~/alans-way` and `~/.alans-way` as well.

### Windows

1. Quit Alan’s Workspace. On Windows, closing the window can hide it in the system tray; choose **Quit** there first.
2. Uninstall `alans-way-localapp` from Windows Settings, or run its uninstaller from `%LOCALAPPDATA%\Programs\alans-way-localapp`.
3. To remove all app data too, delete this folder:

   ```text
   %APPDATA%\Hermes Workspace
   ```

4. If you used the source-build installer and do not need the checkout or private build Node, remove `%USERPROFILE%\alans-way` and `%USERPROFILE%\.alans-way` as well.

## Troubleshooting

Match the exact message first.

| Message | What to do |
| --- | --- |
| `Enter the server SSH address as user@Tailscale-IP.` | Re-enter the server as a user plus literal Tailscale IP. Do not use a DNS or SSH alias in strict tailnet mode. |
| `Could not reach <address> over SSH. Check the address and your key, then try again.` | Confirm Tailscale is connected on both machines and that `ssh <address>` works without a password prompt on this computer. |
| `Tailscale is not installed on this computer. Install it, then check again.` | Install Tailscale, sign this computer into the same tailnet, then choose **Check again**. This exact message belongs to the hosted-computer pairing path, which remains only for computers claimed before hosted setup was withdrawn. |
| `Secure storage is unavailable on this computer.` | Unlock or enable the operating system keychain/credential storage, then restart the app. Without it the app cannot safely keep the hosted setup session of a previously claimed computer. |
| `The saved address is invalid. Re-enter it as user@Tailscale-IP.` | Open **Settings → Connections**, correct the saved server address, save it, and run the check again. |
| `the downloaded installer did not match its checksum - nothing was installed` | Do not run that Windows file. Download again with `scripts/install-windows.ps1`; if it repeats, treat the release as broken. |
| `the downloaded installer did not complete; the previous app was restored` | Reopen the previous app or rerun the installer. The script restored the old copy. |
| `the downloaded app did not match its checksum — nothing was installed` | Do not open that Mac file. Download again with `scripts/install-mac.sh`; if it repeats, treat the release as broken. |
| `the downloaded app is not signed by its publisher — nothing was installed` | Do not bypass macOS. The release failed the publisher check. |
| `the downloaded app failed Gatekeeper/notarization validation — nothing was installed` | Do not bypass macOS. The release failed notarization validation. |
| `The downloaded update did not match its checksum.` | Do not install that update. Check for updates again later; if it repeats, treat the release as broken. |
| `Alan’s Workspace is not in a folder it can update. Move it to Applications first.` | On macOS, quit the copy you opened, move it to `/Applications`, open that copy, and update again. |
| `the app was installed but its local API did not answer within 30s` | Open the installed app directly. If it starts, continue setup; if not, use **Settings → Updates & help → Copy report** once it does open. |

For anything else, open **Settings → Updates & help**, choose **Check setup**, then **Copy report**. Read the report before pasting it anywhere: it includes your saved server and computer SSH addresses. Remove those addresses if you do not mean to share them.
