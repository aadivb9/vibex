# Relay release guide

Relay is an Electron app with the native `node-pty` module. Build each operating-system release on that operating system so the native binary is rebuilt for the correct target.

## Before the first public release

1. Confirm that `com.relay.agentterminal` in `package.json` is the permanent bundle ID you want to own. Changing it later changes the app's identity for signing and updates.
2. Set the real author/company metadata in `package.json`.
3. Increment the package version for every release.
4. Test Codex and Claude Code discovery from a clean account. Relay checks the login shell and common Homebrew, npm, Volta, Bun, and local-bin locations, but each CLI still has to be installed and authenticated by the user.

## Local macOS test build

```bash
npm ci
npm run dist:local
```

The resulting file is explicitly named as unsafe for public distribution:

```text
release/Relay-<version>-mac-<arch>-unsigned.zip
```

It is ad-hoc signed only. Gatekeeper will reject a downloaded copy, so never upload this artifact as a release.

## Public macOS release

### One-time Apple setup

You need:

- Apple Developer Program membership
- A **Developer ID Application** certificate
- App Store Connect API-key credentials (recommended), Apple-ID notarization credentials, or a `notarytool` keychain profile

Install the Developer ID certificate in Keychain, or export it as a password-protected `.p12` for CI. Keep all certificate and notarization secrets outside this directory.

Local Keychain plus API-key example:

```bash
export CSC_NAME="Developer ID Application: Your Company (TEAMID)"
export APPLE_API_KEY="/absolute/path/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

CI certificate example:

```bash
export CSC_LINK="/absolute/path/DeveloperIDApplication.p12"
export CSC_KEY_PASSWORD="certificate-password"
export APPLE_API_KEY="/absolute/path/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

### Build

Build the current Mac architecture:

```bash
npm run dist:prod:mac
```

Build one architecture explicitly:

```bash
npm run dist:prod:mac:arm64
npm run dist:prod:mac:x64
```

Build both architectures:

```bash
node scripts/build-production-mac.cjs --all
```

The command intentionally stops unless it can find an installed Developer ID certificate or `CSC_LINK`, notarization credentials, the production icon, and the entitlements file. `electron-builder` is also run with `forceCodeSigning=true`.

After packaging, the command automatically verifies:

- the complete nested code signature
- a Developer ID Application authority and Team ID
- Gatekeeper acceptance
- a stapled notarization ticket

Public artifacts are named like:

```text
release/Relay-0.1.0-mac-arm64.dmg
release/Relay-0.1.0-mac-arm64.zip
```

The DMG is the human-facing download. Keep the ZIP as well; macOS update systems commonly require it.

### Clean-machine acceptance test

Before publishing, download the release through a browser on a different Mac and verify all of the following:

1. The DMG mounts without a warning.
2. Relay can be copied to `/Applications` and launched normally.
3. `spctl --assess --type execute --verbose=4 /Applications/Relay.app` reports acceptance.
4. A shell opens and receives keyboard input.
5. Installed Codex and Claude Code CLIs are detected when Relay is opened from Finder.
6. Workspace state survives quit/relaunch.

## Windows

Run on Windows with an OV/EV code-signing certificate available through `CSC_LINK` and `CSC_KEY_PASSWORD`:

```powershell
npm ci
npm run dist:prod:win
```

The Windows production command requires code signing and creates an NSIS installer. Test it on a clean Windows VM, including PowerShell, CLI discovery, uninstall, and SmartScreen behavior.

## Linux

Run on Linux:

```bash
npm ci
npm run dist:prod:linux
```

This creates AppImage and Debian-package artifacts. Test on the oldest distribution you plan to support.

## Publish

Relay does not yet have a configured repository, download host, or update feed. Until one is chosen, publish manually to a website/object-storage bucket or create a public repository and attach the artifacts to a tagged release.

Generate or refresh checksums alongside every release:

```bash
npm run release:checksums
```

Production build commands run this automatically. Unsigned test artifacts are deliberately excluded from the manifest.

Release notes should list:

- supported operating systems and architectures
- that Codex and Claude Code are separately installed/authenticated tools
- the checksum
- user-visible changes and known issues

Automatic updates should be added only after the permanent hosting provider and app identity are selected; both become part of the signed update chain.
