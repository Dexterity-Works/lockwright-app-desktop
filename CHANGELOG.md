# Changelog

All notable changes to Lockwright desktop are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Headings are App versions (`package.json` / AppxManifest), not superproject Release tags.

Starts at 0.0.17, after the Lockwright package rename. Earlier history is git.

## [Unreleased]

## [0.0.36] - 2026-12-08

`288adfd4504cd669810e031f355c26502334adc7`

### Fixed

- On the Linux AppImage, the browser extension in a Flatpak browser that runs the extension's host itself, such as Zen given access to your home folder, could not reach the desktop app after 0.0.35 and showed "Desktop app required". Such a browser runs the host script inside its sandbox, where the AppImage cannot mount itself. The script now unpacks the AppImage once into a private folder in the browser's cache (`lockwright-native-host`, about 450 MB, kept for the next start, replaced when the AppImage changes, removed once the AppImage is gone and the browser tries to connect again) and runs the host from there. The first connection after an update takes a couple of seconds. Browsers outside a sandbox start the host as before. The script is rewritten the first time this version starts.
- The extension's host process now exits as soon as the browser closes the connection, instead of staying up to 45 seconds.

## [0.0.35] - 2026-12-04

`c1b453aa9d89e7f6b22d9e23d84667647df7d404`

### Security

- Allowlisted only `masterPassword` on extension IPC `encryptionGet` and `encryptionAdd` so internal desktop keys (`nm.identity.*`, `nm.client.data`) cannot be read or overwritten over IPC, and gated `resetFailedAttempts`, `setAutoLockTimeout`, `setAutoLockEnabled` and `resetTimer` behind an unlocked desktop vault.
- Bundled Linux clipboard helpers (`xsel`, `wl-paste`, `wl-copy`) now run directly when executable or extract into a per-process `0700` temp directory instead of fixed `/tmp/pearpass-*` paths. The Unix IPC socket directory is restricted to `0700` and the listening socket file to `0600`. `PEARPASS_DEV_RESET` is now ignored in packaged builds (`app.isPackaged`).
- On the Linux AppImage, the browser-extension host script pointed into the app's temporary mount under `/tmp`. After the app quit, another local user could put a program at that path, and the browser would run it as you. The script now starts the host through the AppImage file, and it is rewritten the first time this version starts.
- Removing a browser kept the pairing code, so the removed browser, or anyone who had seen the code, could pair again without asking. Removing a browser now replaces the pairing code. If the new code can't be saved, nothing is removed.
- On Linux, another user on the same computer could stop clipboard clearing for you with a file in the shared `/tmp` folder. The clear timer's file now lives in the app's own data folder, and when a clear can't be scheduled the app says "Copied, but the clipboard will not be cleared automatically".
- With logging on, an encrypted export wrote the whole vault, passwords included, in plain text to `core.log`. Export and import commands now log only their size.
- A member of any vault you share could make this device delete a different vault. A request to remove a device or delete a vault now runs only when it comes from a current member of that vault, and a removal only when it names this device.
- On Windows and macOS, an invite whose vault id matched a vault on this device in a different case paired into that vault's storage and corrupted it. Invites with a malformed vault id, or one that matches a local vault in any case, are now refused.

### Removed

- The GitHub Actions checks on pull requests and pushes. The macOS build workflow stays; the superproject's release dispatches it.

### Fixed

- Quitting the Linux AppImage left the vault process and the browser-extension host running from the unmounted image, where they crashed with SIGBUS and left core dumps. Quit now stops the host and waits for the vault process to exit, killing it after 5 seconds.
- Restarting the app to apply an update left the old vault process running beside the new one, which could still hold the vault storage. The restart now stops the old vault process first.
- A damaged block in the local vault database crashed the vault process each time a write reached it. The store that hit the error now stops, its actions fail with `STORAGE_CORRUPT` (or `STORAGE_ERROR` for other write failures), and the rest of the app keeps working.
- Two parts of the app opening the encryption store at the same time, such as the lock screen and the browser extension, could leave it locked so every read from it failed until the app restarted. They now share one open, and locking during an unlock closes the store.
- A failed read of the desktop's identity keys could create a new identity, which unpaired every browser. A failed read now gives `ENCRYPTION_READ_FAILED` and keeps the stored identity.
- When the browser connection failed to shut down cleanly, the "Browser extension" toggle stayed on with no browsers left, and turning it off did nothing. The toggle now shows whether the connection is running, and a failed turn-off shows its error.
- A deleted entry could come back after sync on a slow device and stay in the list. Sync now runs its reconcile steps one at a time, and a delete removes the entry's older-format copy first.
- A master password change that stopped partway, because the app closed or one vault failed to open, left vaults that neither password opened. The change now records its progress, and the next unlock finishes it: with the new password, or with the old one if the change stopped before the switch. Vaults already stuck from an earlier change are not recovered by this.
- Changing a protected vault's password stored a wrap of a new random key instead of the vault's own key. Unlocking still worked because the app reads the key kept on the device, but the stored wrap did not open the vault. A password change now wraps the vault's key, and a vault changed earlier gets a correct wrap the next time you unlock it with its password.
- Cancelling a pairing just after the other device accepted it left a vault and its network connections open in the background. Cancelling now closes them.
- The vault process no longer leaks a network connection for each website icon it loads. Connections the server closed stayed open until the app quit. bare-http1 moves to 4.6.3, bare-fetch to 3.4.1 and bare-sidecar to 0.5.14, which fix it.

## [0.0.34] - 2026-11-01

`f99b7d5064c72c8ea52819238d2929e2353cbb11`

### Fixed

- Locking, or switching to another vault, while a vault was applying synced changes could crash the vault process with `Cannot read properties of null (reading 'flushing')`. hypercore moves to 11.39.6, which fixes it.
- Quitting the app while the vault database was still opening could crash it. rocksdb-native moves to 3.19.2, which fixes it.

## [0.0.33] - 2026-10-26

`b188e11bf8d06465cd6a276f673b4899ed6cb958`

### Fixed

- When the encryption store can't be read, the pairing code no longer changes and paired browsers are no longer forgotten. Pairing and the extension connection fail with `ENCRYPTION_READ_FAILED` instead of `CLIENT_NOT_PAIRED` or `PairingSecretPersistenceFailed`.
- The browser extension's pairing check no longer fails while the desktop app is locked. Pairing reads open the encryption store, which the lock closes, before reading it.
- Two browsers connecting at once while the desktop app is locked no longer leave every pairing read failing until the app restarts. They share one opening of the encryption store.
- When the encryption store won't open, `ENCRYPTION_READ_FAILED` gives the reason instead of `Encryption not initialised`.
- Unpairing a browser shows the error when it fails instead of doing nothing. Once the browser is removed, it leaves Your Devices even if a later step fails.

## [0.0.32] - 2026-10-26

`bec7715027deec6729375d144d05c9d1a2721cd1`

### Fixed

- When the vault process stops, the app starts it again and locks, instead of showing the vault while every action and browser-extension pairing fails with `CHANNEL_CLOSED`. It writes the exit code, signal, and last error lines to stderr even with logging off. Until a new vault process is up, vault actions fail with `WORKLET_EXITED`.
- A vault process that stops while the app is still starting is started again too, and its last error lines reach stderr.

## [0.0.31] - 2026-10-26

`436ef5a1ee4d60bab6d227e2d0f8e174ea157978`

### Changed

- The unique-ID, password check, password generator, QR, and validator utils now come from one package, `lockwright-lib-utils`.

### Security

- A use-after-free in the network library (host lookups and network-interface watching) could corrupt the vault process's memory and crash it. udx-native moves to 1.22.0, which fixes it.

## [0.0.30] - 2026-10-03

`c75daa893ad2c6f2d624a029bd3e1ac9e8b97037`

### Changed

- Build the UI kit from source; pnpm no longer runs the kit's install script.
- With a type selected in the sidebar, Add Item opens that type's form directly instead of the type menu.

### Fixed

- Generator history shows vault entries whose password matches, including ones saved before labels were stamped.
- Generator history shows as soon as the Generator opens.
- Generator history no longer loses entries when another device writes at the same time or has not synced yet.
- A password generated on a device whose clock is behind another device's stays at the top of generator history instead of dropping out.
- Cleared generator history stays cleared when another device or an older app version has not caught up. Generating and using a password at once no longer adds it twice.

## [0.0.29] - 2026-10-02

`3f74ad1fbe59a134cb788eee71ed0990b6e5ee69`

### Added

- A GitHub Actions workflow builds macOS DMGs for arm64 and x64 on dispatch. Without signing secrets it ad-hoc signs them and names them `-unsigned`.

### Fixed

- macOS builds null the upgrade link like Windows and Linux. They no longer follow PearPass's Pear update link or keep the vault in a storage folder keyed by it.

### Removed

- The `pear:build:darwin:*` and `pear:build:linux:*` scripts and the `pear-build` dev dependency. Every build nulls the upgrade link, so no build ships a Pear OTA drive.

## [0.0.28] - 2026-09-30

`6faed0f9154115f2722e735db9e5f0f0d56402ac`

### Security

- KeePass import parses with a supported xmldom (0.8.15) instead of the deprecated 0.7.13.

### Changed

- Generate and Copy sit above the generated password. The Generator page drops its bottom Copy Password button.
- The browser-extension native host is built from `native-host/` in this repo and names the Lockwright socket itself, instead of rewriting the PearPass bridge bundle.

### Removed

- The unused `lockwright-utils-pattern-search` dependency.
- The Electron Forge MSIX build and the Windows Pear staging scripts. Windows ships as the electron-builder NSIS installer.
- The `tether-dev-docs` dev dependency. The ESLint config lives in the repo.

## [0.0.27] - 2026-09-27

`8d75d4629859d202f7d4e42f97821e57ed71e639`

### Security

- The renderer runs isolated and sandboxed with no Node access. Everything it needs comes through a contextBridge API, and the bundle carries no Node builtins.
- The native-messaging server runs in the main process next to the vault client. The extension protocol is unchanged, and existing pairings carry over.
- Electron 44. Only web and mail links open outside the app, and the renderer has a content security policy.
- One running Lockwright per profile. A second launch focuses the first, and a live socket is never deleted.

### Changed

- Renderer errors reach the Diagnostics log. Vault-file imports no longer depend on Node crypto.

## [0.0.26] - 2026-09-26

`8d12b446874c983511c486751d05ac9f0631932f`

### Security

- Auto-lock controls need a paired session, and only a verified request resets the inactivity timer.
- Vault calls from the renderer are checked against an allowlist in the main process.
- The desktop proves it owns the Windows pipe, with an HMAC over a per-start secret, before the extension host sends anything. Update the extension with it.
- Command ids match the bridge again, so a kick from the extension reaches the vault.

### Changed

- 28 unused dependencies removed. The disabled 2FA import/export feature, modules nothing imported, and unreferenced assets are deleted.
- The renderer ships minified without its source map (11 MB to 1.6 MB). The fixed three-second loader is gone.
- Renderer errors reach the Diagnostics log.
- Pin native-messaging-bridge `8ad5022`, lib-data-import `6a872f3`, and the utils libraries to commits without install hooks.

### Fixed

- The test suite runs green.

## [0.0.25] - 2026-09-26

`9f57e1d733e098e6c2ab5061574735a62b000a4e`

### Security

- The Windows native-messaging pipe is private to the user and gets a new random name on every start. Update the extension too.
- Copied secrets reach the clipboard helper over stdin, never a temp file.
- Five wrong extension pairing codes rotate the code. The compare is constant-time.
- Secure requests are checked for replay after decrypting, and a reused nonce is rejected.

### Changed

- The revoke dialog says the device keeps reading until the vault is moved.
- Pin native-messaging-bridge `db6158a` and lib-data-import `5178ac2` (KDBX size cap, linear CSV split).

## [0.0.24] - 2026-09-24

`812fba79e2e17c7939426ccad01f840e5e72ef64`

### Fixed

- Clipboard replacement can be turned off.
- Generator history shows each site and entry a generated password was used for.

## [0.0.23] - 2026-09-22

`69c6e3c8c45f18beebfd59f0940da53876320166`

### Fixed

- Linux packaging finds the vault worklet under `lockwright-lib-vault-core`.

## [0.0.22] - 2026-09-10

`7e308a0605a3b1a708fc700d82b01901211a545d`

### Fixed

- Handshake accepts a browser still in PENDING pairing so the first pair can log in. A correct master password is no longer shown as wrong.

## [0.0.21] - 2026-09-05

`1959b3878630a34cad609a88e4a27568895c4acb`

### Fixed

- Login URIs store as typed. Edit unwraps glued `https://androidapp://` so Save writes the app URI.

## [0.0.20] - 2026-09-05

`44f1bbb00605b20c5301a7f3e5110a2c78eca7c9`

### Changed

- Unlock does not wait on Autobase catching up other writers.

### Fixed

- Authenticator asks for OTP codes so digits and the 1s timer show after Home skipped them.
- Native-messaging vault list no longer probes encryption and vault status before the list.
- Native-messaging skips extra status probes unless debug logging is on.

## [0.0.19] - 2026-09-04

`eb6d08ec8b068eb517c80d1d2bddd1857ecc0521`

### Added

- Settings lists paired browsers. Unpair one without wiping the rest.

## [0.0.18] - 2026-09-02

`b9dea4cc24cbcc34a7dca6354897f9d86b6d1e18`

### Added

- Pairing uses the Chrome Web Store Chromium extension id `mjkngfebbgbofnimnppidjfbifpbimgp`.

### Fixed

- Stale AppImage native-messaging hosts are killed so a new AppImage can bind.
- Splash does not redraw on an unchanged resize.
- AppImage taskbar `.desktop` Exec stays on this install.
- `linux.desktop` nested under `entry` for electron-builder 26.
- Native-host IPC and CORESTORE restamped to Lockwright after a PearPass copy.

## [0.0.17] - 2026-08-31

`ca6d8c856cff54c3fdccabf9a0c6d8272a63f1fd`

### Fixed

- A PearPass vault copied onto disk is treated as a vault, not empty.

[unreleased]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/8d75d4629859d202f7d4e42f97821e57ed71e639...HEAD
[0.0.27]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/8d12b446874c983511c486751d05ac9f0631932f...8d75d4629859d202f7d4e42f97821e57ed71e639
[0.0.26]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/9f57e1d733e098e6c2ab5061574735a62b000a4e...8d12b446874c983511c486751d05ac9f0631932f
[0.0.25]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/812fba79e2e17c7939426ccad01f840e5e72ef64...9f57e1d733e098e6c2ab5061574735a62b000a4e
[0.0.24]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/69c6e3c8c45f18beebfd59f0940da53876320166...812fba79e2e17c7939426ccad01f840e5e72ef64
[0.0.23]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/7e308a0605a3b1a708fc700d82b01901211a545d...69c6e3c8c45f18beebfd59f0940da53876320166
[0.0.22]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/1959b3878630a34cad609a88e4a27568895c4acb...7e308a0605a3b1a708fc700d82b01901211a545d
[0.0.21]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/44f1bbb00605b20c5301a7f3e5110a2c78eca7c9...1959b3878630a34cad609a88e4a27568895c4acb
[0.0.20]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/eb6d08ec8b068eb517c80d1d2bddd1857ecc0521...44f1bbb00605b20c5301a7f3e5110a2c78eca7c9
[0.0.19]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/b9dea4cc24cbcc34a7dca6354897f9d86b6d1e18...eb6d08ec8b068eb517c80d1d2bddd1857ecc0521
[0.0.18]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/ca6d8c856cff54c3fdccabf9a0c6d8272a63f1fd...b9dea4cc24cbcc34a7dca6354897f9d86b6d1e18
[0.0.17]: https://github.com/Dexterity-Works/lockwright-app-desktop/compare/21b9f29828856acad42fda07d65da0e2e75c1944...ca6d8c856cff54c3fdccabf9a0c6d8272a63f1fd
