# Stable release checklist

Use this checklist for the desktop **Alan’s Workspace** release. The release workflow builds from a tag and publishes GitHub release assets; it does not use a manually edited package artifact.

The next stable version must be **0.21.15 or higher**. `desktop/package.json` is the version source of truth: a final tag `vX.Y.Z` or release-candidate tag `vX.Y.Z-rc.N` is accepted only when its base `X.Y.Z` equals `desktop/package.json`’s `version`.

## 1. Pre-flight

1. Choose the release commit on `main`.
2. Check the latest `tests` workflow run for that commit. The required aggregate job is `gate`; it must be green. Its inputs are the real jobs `changes`, `desktop`, `desktop-electron`, `desktop-windows` and `package-and-test`. Do not treat the pull-request-only `quick` job as a replacement.
3. Check the working tree is clean and the version is not already tagged:

   ```sh
   git status --short
   git tag --list 'vX.Y.Z*'
   ```

4. In `desktop/`, set the exact base version and commit the result:

   ```sh
   cd desktop
   npm version X.Y.Z --no-git-tag-version
   cd ..
   git add desktop/package.json desktop/package-lock.json
   git commit -m "Release X.Y.Z"
   git push origin main
   ```

5. Wait for the `tests` workflow on that pushed commit and confirm `gate` is green again.
6. Prepare the release notes before tagging. The workflow creates a draft with generated notes and later publishes the final release automatically, so you may have only the build window in which to replace them.

## 2. Build a release candidate

1. Tag the exact release commit:

   ```sh
   git tag vX.Y.Z-rc.1 <release-commit-sha>
   git push origin vX.Y.Z-rc.1
   ```

2. Open the `release` workflow run for the tag. Its jobs are `draft`, matrix `build`, `upload` and `publish`.
3. Confirm `draft` created a draft release named `vX.Y.Z-rc.1`.
4. Confirm all three `build` legs finish. The Linux leg is marked optional and may fail without stopping the release; macOS and Windows must succeed.
5. Confirm `upload` finishes.
6. Confirm `publish` is skipped or otherwise does not publish the candidate. Any tag containing `-` stays a draft by design.
7. While the draft exists, check these required assets:

   - `OpenAlan-mac.dmg`
   - `OpenAlan-mac.dmg.sha512`
   - `OpenAlan-mac.zip`
   - `OpenAlan-mac.zip.blockmap`
   - `OpenAlan-windows-setup.exe`
   - `OpenAlan-windows-setup.exe.blockmap`
   - `latest.yml`
   - `latest-mac.yml`

   `OpenAlan-linux.AppImage` and `latest-linux.yml` may be present, but Linux is an optional build leg and is not part of this stable desktop checklist.

8. Replace the generated notes with the prepared notes while the release is still a draft. If the build finishes before you edit them, fix them immediately after publication instead; do not rebuild only for notes.

## 3. Check the candidate artifacts

### macOS

On a Mac, download `OpenAlan-mac.dmg` and `OpenAlan-mac.dmg.sha512` from the draft, then:

1. Compare the checksum:

   ```sh
   shasum -a 512 OpenAlan-mac.dmg
   cat OpenAlan-mac.dmg.sha512
   ```

   The first 128 hexadecimal characters must match exactly.

2. Mount the DMG and verify the app:

   ```sh
   hdiutil attach -nobrowse -readonly OpenAlan-mac.dmg
   codesign --verify --deep --strict /Volumes/<volume>/alans-way-localapp.app
   codesign --verify -R='anchor apple generic and certificate leaf[subject.OU] = "8GAN9UP93W"' /Volumes/<volume>/alans-way-localapp.app
   xcrun stapler validate /Volumes/<volume>/alans-way-localapp.app
   hdiutil detach /Volumes/<volume>
   ```

   Replace `<volume>` with the mounted volume name. All three verification commands must succeed. If stapler validation cannot run in the environment, `spctl --assess --type execute` is the fallback the installer uses.

3. Confirm the bundle identifier is `app.alans-way.localapp`.

### Windows

On Windows, download `OpenAlan-windows-setup.exe` and `latest.yml` from the draft.

1. Confirm the file name is exactly `OpenAlan-windows-setup.exe`.
2. Compute the installer SHA-512 in the same base64 form electron-builder writes:

   ```powershell
   $sha = [System.Security.Cryptography.SHA512]::Create()
   $stream = [System.IO.File]::OpenRead((Resolve-Path .\OpenAlan-windows-setup.exe).ProviderPath)
   try { [Convert]::ToBase64String($sha.ComputeHash($stream)) } finally { $stream.Dispose(); $sha.Dispose() }
   ```

   Compare the output case-sensitively with the `sha512` value under `- url: OpenAlan-windows-setup.exe` in `latest.yml`.
3. Treat the installer as unsigned. The workflow does not provide a Windows signing certificate, so do not write release notes or user instructions claiming an Authenticode signature.

## 4. Manual test pass on macOS

Use the release-candidate artifacts, not a source build. A clean user profile or machine is best.

1. Remove prior test installs only from the test machine/profile.
2. Install the downloaded candidate DMG manually. The unmodified install scripts always select the latest published stable release, so they cannot test a draft candidate.
3. Open the app. Confirm the first screen says **Welcome to Alan’s Workspace** and shows the prerequisites.
4. Sign in to Telegram with the QR or phone flow.
5. Use **Use my own server**, enter the test server as `user@<tailscale-ip>`, and connect.
6. Finish model and bot setup. Use a test Hermes server and test bot, not production data.
7. Send and receive a Telegram bot message.
8. Set up or open **Hermes Desktop** chat and send and receive a message there.
9. Ask the bot to open a harmless page in the Browser pane. Confirm the page opens and the bot can act in its assigned tab.
10. Open the Terminal pane, run a harmless command such as `pwd`, and confirm output appears.
11. Open **Settings → Updates & help → Check setup** and resolve or explain every warning/failure.
12. Quit and reopen the app. Confirm Telegram and browser sign-ins restore.
13. Install stable `v0.21.14` on another test profile/machine, then install the candidate over it. Confirm settings and sign-ins survive. This tests replacement, not the end-to-end updater.
14. Note the updater limitation below.

## 5. Manual test pass on Windows

Use a test Windows machine or clean test user.

1. Install from scratch using the candidate `OpenAlan-windows-setup.exe`. The unmodified install script always selects the latest published stable release, so it cannot test a draft candidate.
2. Confirm SmartScreen treatment matches the unsigned installer and write down the exact wording shown.
3. Complete first launch, Telegram sign-in, own-server connection, model setup and bot setup as on macOS.
4. Send and receive a Telegram bot message.
5. Set up or open **Hermes Desktop** chat and send and receive a message there.
6. Ask the bot to open a harmless page in the Browser pane and act in it.
7. Open the Terminal pane and run a harmless command.
8. Open **Settings → Updates & help → Check setup** and resolve or explain every warning/failure.
9. Close the window, confirm whether it stays in the system tray, then choose **Quit**. Reopen and confirm sign-ins restore.
10. Install stable `v0.21.14` on another test profile/machine, then install the candidate over it. Confirm settings and sign-ins survive.
11. Confirm `%LOCALAPPDATA%\Programs\alans-way-localapp` is the install location and `%APPDATA%\Hermes Workspace` is the data location.

## 6. Updater verification

A release candidate cannot be found by the stable updater: the updater uses the published latest stable release, while `vX.Y.Z-rc.N` is a draft and contains `-`. Do not claim the end-to-end update was tested merely because the candidate installed over `v0.21.14`.

After the final release is published, before announcing it broadly:

1. On a Mac test machine running `v0.21.14`, open **Settings → Updates & help → Check for updates**.
2. Confirm `vX.Y.Z` is offered, downloaded and installed after restart.
3. Confirm the app relaunches as `vX.Y.Z` and sign-ins remain.
4. Repeat on Windows running `v0.21.14`.
5. If either path fails, do not announce the release; prepare a higher patch release with the fix.

## 7. Publish the final release

1. Fix release-candidate findings on `main`. Keep `desktop/package.json` at the same `X.Y.Z` unless you are abandoning that version number.
2. If only code changed, tag another candidate (`vX.Y.Z-rc.2`, then increment N) and repeat the relevant candidate checks.
3. When the candidate passes, tag the final release from the exact approved commit:

   ```sh
   git tag vX.Y.Z <approved-commit-sha>
   git push origin vX.Y.Z
   ```

4. Watch the `release` workflow. `draft` and `upload` must pass. Because the final tag has no `-`, the `publish` job publishes the release and marks it latest after upload.
5. Verify the public release page has the final notes and the required assets.
6. Verify `latest.yml` and `latest-mac.yml` are present and reference `vX.Y.Z` assets.
7. Run the post-publish updater verification above.
8. Announce only after those checks pass.

## 8. Roll back

There is no downgrade channel. `allowDowngrade` is false, and returning to Stable never downgrades a newer install.

- Before publication: a candidate is only a draft. Delete the draft release and, if needed, delete the bad candidate tag locally and remotely. Then fix the code and tag the next `-rc.N`.
- After publication: do not re-upload assets to that release and do not reuse its tag. Revert or fix on `main`, bump to a higher version, run the release process again, and publish the higher version. Users who already installed the bad build need the higher fixed release or manual reinstallation.
- If the bad final release must stop being the advertised latest while a fix is prepared, mark a known-good release as latest or edit the bad release’s state in GitHub. This does not remove the bad build from machines that already installed it.

## 9. Release notes template for this stable

Replace `X.Y.Z` before use. Keep the user-facing headings; do not include internal lane names, pull-request numbers or commit jargon.

```markdown
## What you will notice

- A unified chat list and thread bring Telegram, Hermes Desktop and Alan’s Way conversations together.
- Hermes Desktop opens in a chat-focused embedded view, with its sidebar available.
- Alan’s native chat is marked beta. It can queue messages while the server is unreachable and compact long or idle conversations before sending.
- First-run setup now says what you need before you start and handles existing Hermes servers, models and bots more clearly.
- Browser windows restore more carefully after startup, sign-in, navigation and quitting.

## Faster and lighter

- Startup defers non-critical work and lazy-loads heavier parts of the app.
- Restored browser tabs load when you use them instead of all at once.
- Terminal output, idle timers and packaged assets use fewer resources.

## Fixed

- Quitting is more reliable when pages, keychains or terminal processes stall.
- Windows installation validates checksums case-sensitively and restores the previous app when installation fails.
- macOS and Windows installation replace the app by rename, so an interrupted install is less likely to remove the working copy.
- Windows tunnel and helper-process failures are plainer and no longer show extra console windows.
- Telegram chat handles sign-in corrections, reconnect gaps and message formatting more accurately.
- Native chat keeps queued messages across restarts and avoids losing an in-flight message.

## Notes

- Alan’s native chat is beta. Telegram and Hermes Desktop remain the stable chat surfaces.
- The Windows installer is unsigned; SmartScreen can warn. The installer script verifies its checksum.
- macOS release artifacts are built for Apple Silicon.
```
