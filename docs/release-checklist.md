# Stable release checklist

Steps from a green `main` to a published stable desktop release. Mac only for now. The release workflow builds from a tag; never upload a hand-built package.

Replace `X.Y.Z` throughout. **[Apple]** marks a step that needs the owner's Apple credentials. **[Person]** marks a step that needs someone at the keyboard.

## 0. Blockers to clear before the first tag

1. **Windows and Linux.** `release.yml` still builds Windows and requires it, builds Linux when it can, and publishes both as part of the latest release. Existing Windows installs would then be offered `X.Y.Z`. For a Mac-only release, either change the workflow and decide what the Windows download link and existing Windows installs should get, or accept shipping untested Windows and Linux builds and correct the release notes. The owner decides.
2. **[Apple]** The five signing secrets exist: `gh secret list` shows `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. To set them, run `desktop/scripts/setup-signing-secrets.sh` on the Mac that holds the Developer ID certificate. Without them the build still succeeds, but unsigned or not notarized.
3. All planned features for the release are merged.
4. `docs/releases/vX.Y.Z.md` exists and matches them.

## 1. Bump the version on a green `main`

1. Check that the `tests` workflow's `gate` job is green on the latest `main` commit. The pull-request-only `quick` job does not count.
2. Check the version is unused: `git tag --list 'vX.Y.Z*'` prints nothing. `X.Y.Z` must be higher than the latest stable tag.
3. Bump the desktop version:

   ```sh
   cd desktop
   npm version X.Y.Z --no-git-tag-version
   cd ..
   ```

   This changes `version` in `desktop/package.json` (the source of truth) and in two places in `desktop/package-lock.json` (top level and `packages[""]`).

   Do not bump these for a desktop release: `ios/project.yml` (`MARKETING_VERSION`, mobile releases separately), the root `package.json` (CU MCP package), `pyproject.toml` (companion) and `mobile/voice/plugin.yaml`.
4. Commit as `Release X.Y.Z`, merge it to `main`, and wait for `gate` to be green on that commit. Note its SHA.

From this commit on, nightlies are numbered `X.Y.(Z+1)-nightly.YYYYMMDD`.

## 2. Release candidate

1. Tag the release commit and push the tag:

   ```sh
   git tag vX.Y.Z-rc.1 <sha>
   git push origin vX.Y.Z-rc.1
   ```

2. Watch the `release` workflow. `draft`, every required `build` leg and `upload` must pass. `publish` must be skipped: any tag containing `-` stays a draft.
3. Check the draft has `OpenAlan-mac.dmg`, `OpenAlan-mac.dmg.sha512`, `OpenAlan-mac.zip`, `OpenAlan-mac.zip.blockmap` and `latest-mac.yml`.

## 3. Verify the candidate's signature and notarization

On a Mac:

1. Download and compare the checksum. The two values must match.

   ```sh
   gh release download vX.Y.Z-rc.1 -p 'OpenAlan-mac.dmg*' -D <empty-folder>
   cd <empty-folder>
   shasum -a 512 OpenAlan-mac.dmg | cut -d' ' -f1
   cat OpenAlan-mac.dmg.sha512
   ```

2. Mount it and check the app. Every command must succeed.

   ```sh
   hdiutil attach -nobrowse -readonly OpenAlan-mac.dmg
   APP="/Volumes/<volume>/alans-way-localapp.app"
   codesign --verify --deep --strict "$APP"
   codesign --verify -R='anchor apple generic and certificate leaf[subject.OU] = "8GAN9UP93W"' "$APP"
   xcrun stapler validate "$APP"
   spctl --assess --type execute -vv "$APP"
   defaults read "$APP/Contents/Info" CFBundleIdentifier
   defaults read "$APP/Contents/Info" CFBundleShortVersionString
   hdiutil detach "/Volumes/<volume>"
   ```

   Expected: `spctl` prints `accepted` and `source=Notarized Developer ID`; the identifier is `app.alans-way.localapp`; the version is `X.Y.Z-rc.1`. The bundle must still be named `alans-way-localapp.app`, because the updater and `scripts/install-mac.sh` look for that path.

## 4. Update from the previous nightly in place **[Person]**

The updater cannot see a draft, so replace the app by hand. The install script cannot be used either: it installs the latest published stable release.

1. On a test Mac running the latest nightly, with a test server and test bot, set up: at least one bot, a few open tabs, a Telegram sign-in, a Hermes sign-in and a custom avatar.
2. Quit the app. Copy the data folder as a backup:

   ```sh
   cp -Rp "$HOME/Library/Application Support/Hermes Workspace" <backup-folder>
   ```

3. Open the candidate DMG (download it in a browser, so macOS shows its first-open prompt) and drag the app to Applications, choosing **Replace**.
4. Open it. Check:
   - Only one copy of the app is in `/Applications`.
   - The data folder is still `~/Library/Application Support/Hermes Workspace` and no second data folder appeared beside it.
   - Bots, tabs, avatar, Telegram and Hermes sign-ins and settings are all still there.
   - If bot control of the Mac was on before, it still works.
5. Repeat from the latest stable release on another profile or machine.

## 5. Fresh install **[Person]**

Use a new macOS user account or a clean Mac.

1. Install from the candidate DMG. macOS must not say the developer cannot be verified.
2. The Dock, menu bar, window title and first screen say **Open Alan**. Bots are called "bot" on every screen you visit.
3. The first screen offers your own server only. No hosted or claim-code option is visible.
4. Connect a test server as `user@<tailscale-ip>`, finish setup, and sign in to Telegram.
5. Open a bot that has both chats. Switch between Hermes and Telegram, and send and receive a message in each. The Hermes thread is the one the Hermes phone app shows for that bot.
6. No separate app chat view and no "One chat thread per bot" switch appear anywhere.
7. Have a bot open a page. Its tab shows only while viewing that bot; a tab you open shows for every bot.
8. Leave an unpinned tab unused for more than 12 hours: it closes. A pinned tab stays.
9. Have a bot run a page script that changes the page: it asks for approval. A plain read does not.
10. Open the Terminal tab and run `pwd`.
11. Open **Settings → Updates & help → Check setup** and resolve or explain every warning.
12. Quit and reopen. Sign-ins are restored.

If any check fails, fix it on `main`, keep the version at `X.Y.Z`, tag `vX.Y.Z-rc.2` (then 3, and so on) and repeat sections 3 to 5 as far as the fix reaches.

## 6. Final tag

1. In `docs/releases/vX.Y.Z.md`, confirm every **[pending]** line, then remove the markers and the "Before publishing" note. Merge that to `main`.
2. Get the owner's go-ahead. Pushing the final tag publishes the release as latest with no further prompt.
3. Tag the exact commit the approved candidate was built from, not the later notes commit:

   ```sh
   git tag vX.Y.Z <approved-rc-sha>
   git push origin vX.Y.Z
   ```

4. As soon as the `draft` job finishes, and while the build is still running, put in the notes:

   ```sh
   gh release edit vX.Y.Z --title "Open Alan X.Y.Z" --notes-file docs/releases/vX.Y.Z.md
   ```

5. `draft`, `build`, `upload` and `publish` must all pass. If one fails before publication, re-run the failed jobs.

## 7. Check the published release

The final tag is a new build, not a copy of the candidate.

1. Repeat section 3 on the published DMG. The version is `X.Y.Z`.
2. The release page shows the right notes and is marked latest, and `latest-mac.yml` names `X.Y.Z`.
3. **[Person]** On a Mac running the previous stable release, choose **Settings → Updates & help → Check for updates**, install, and confirm the new version, data and sign-ins.
4. **[Person]** Do the same from the last nightly after choosing the **Stable** channel and reopening the app.
5. **[Person]** On a clean Mac, `curl -fsSL https://openalan.com/install-mac | sh` installs `X.Y.Z`, and <https://openalan.com/download/mac> downloads it.
6. Check whether the plugin repository's reviewed desktop pins need to move to `X.Y.Z`.
7. Announce only after these pass.

## 8. Roll back

There is no downgrade: the updater never installs an older version.

- **Candidate or unpublished final:** delete the draft release and its tag (`gh release delete <tag> --cleanup-tag`), fix, and tag again. Only a tag that was never published may be reused.
- **Published:** do not move the tag or replace assets. First stop new installs by marking the previous good release as latest (`gh release edit v<previous> --latest`). Then fix on `main`, bump to a higher patch version and run this checklist again. Machines that already updated need that higher release.
- If the data itself was damaged, restore the data folder from a backup while the app is quit.

See [release channels](release-channels.md) for how Stable and Nightly choose what to install.
