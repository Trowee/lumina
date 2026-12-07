<div align="center">

<img src="src-tauri/icons/icon.png" width="128" alt="Lumina logo" />

# Lumina

**Ultra-fast, beautiful storage cleaner for Windows.**
Find what eats your disk, clean junk safely, and let it tidy up overnight — with a CPU limit so you never notice it running.

Rust · Tauri 2 · ~3 MB installer · No admin rights needed to install

[Download the latest release](https://github.com/Trowee/lumina/releases/latest)

<br>

<img src="docs/media/tour.gif" width="860" alt="Lumina: Space Lens, Large files, Diagnosis and Automation" />

</div>

---

## Features

**Analysis**
- ⚡ Multi-threaded disk scanner built on raw Win32 `FindFirstFileExW` with large-fetch buffers — scans hundreds of thousands of files per second.
- ◔ Interactive **sunburst** and folder tree sorted by size; drill into any folder (including folders that only contain files).
- 📄 **Large files** view with a delete-safety rating for each file: *safe*, *review* or *keep* — with a plain-language reason (pagefile, hibernation file, game data, installers, ISO images, build output…) and a one-click fix where one exists.
- 🎬 Filters by type: videos, images, audio, documents, archives, disk images, installers, apps, dev, games, temp.
- 🔁 **Duplicate finder** (size → partial hash → full BLAKE3).
- 💡 **Diagnosis** with a storage-health score and concrete tips (oversized pagefile, hibernation, old Windows update files, the Recycle Bin, crash dumps…).

**Cleaning**
- 🧹 ~40 junk categories: user/Windows temp, browser caches, shader caches (NVIDIA, AMD, DirectX), crash dumps, Windows Update leftovers, Delivery Optimization, npm/pip/cargo/NuGet caches, logs and more.
- 🎚 **Easy mode** with presets (Quick & Safe, Deep Clean, Gaming, Developer, Privacy, Maximum) and **Advanced mode** where every category, rule and thread count is configurable.
- 🗑 Empty the Recycle Bin in one click from the Overview.
- 🧩 Custom rules (path + pattern + minimum age), exclusions, dry run, Recycle Bin for personal files.
- 🛡 Hard-coded protection: Lumina refuses to touch system files such as `pagefile.sys` and `hiberfil.sys`, and everything under `C:\Windows` except known-safe cache folders.

**Automation**
- 🌙 Background and **overnight** maintenance through Windows Task Scheduler (or the built-in scheduler).
- 🐢 **CPU limit** (for example 15%) with Windows EcoQoS / efficiency mode, or *unlimited* for a full analysis.
- 🔔 Tray icon; it starts minimized and tells you what it freed while you were away.

**Polish**
- 🍎 Apple-style glass UI (acrylic / mica), light and dark themes, accent colors, macOS-style or Windows-style window controls.
- 📜 Detailed logs and cleaning history, exportable.
- 🌍 Serbian and English.
- 🔄 **One-click auto-update** from GitHub releases. The update is signed and verified, and the app restarts by itself.

## Screenshots

| Overview | Space Lens |
|:-:|:-:|
| <img src="docs/media/overview.png" alt="Overview" /> | <img src="docs/media/lens.png" alt="Space Lens" /> |
| **Large files** | **Diagnosis** |
| <img src="docs/media/large.png" alt="Large files" /> | <img src="docs/media/insights.png" alt="Diagnosis" /> |
| **Cleanup** | **Automation** |
| <img src="docs/media/clean.png" alt="Cleanup presets" /> | <img src="docs/media/auto.png" alt="Automation" /> |

**Smart Clean in action:**

<div align="center"><img src="docs/media/clean.gif" width="760" alt="Smart Clean" /></div>

<sub>Screenshots use the built-in demo data. In the real app the window is translucent (Acrylic or Mica), so your desktop shows through the glass.</sub>

## Install

1. Download `Lumina-Installer-x.y.z.exe` from the [latest release](https://github.com/Trowee/lumina/releases/latest).
2. Run it. Lumina installs for your user (`%LOCALAPPDATA%\Programs\Lumina`) and adds a Start-menu shortcut. No admin prompt is needed.
3. Some cleanups (Windows Update cache, system temp, DISM) need admin rights. Use **Run as admin** inside the app when you want those.

**Updating:** when a new version is out, Lumina shows a small banner. Click **Update**; it downloads, installs and restarts on its own. You can also check by hand in *Settings → About → Check for updates*.

**Uninstall:** use *Settings → Apps* in Windows. Your settings and logs are kept in `%LOCALAPPDATA%\Lumina`.

## Build from source

Requirements: Windows 10/11, [Rust](https://rustup.rs) (stable), [Node.js](https://nodejs.org) 18+, and WebView2 (preinstalled on Windows 11).

```powershell
npm install
npm run dev      # run with hot reload
npm run build    # release exe + NSIS installer in src-tauri/target/release/bundle/nsis
```

The UI is plain HTML/CSS/ES modules in `ui/` (no bundler). Opening `ui/index.html` through any static server, without Tauri, runs it against a mock backend, which is handy for UI work.

### Signing and releases (maintainers)

The auto-updater only accepts builds signed with the project's updater key.

1. Create a key once: `npx tauri signer generate -w %USERPROFILE%\.tauri\lumina.key`. Put the **public** key in `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`. **Never commit the private key.**
2. In the GitHub repo, open *Settings → Secrets and variables → Actions* and add:
   - `TAURI_SIGNING_PRIVATE_KEY`: the contents of `lumina.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the key's password (empty if none)
3. Bump the version in `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `package.json`, then:
   ```powershell
   git tag v1.1.0
   git push origin v1.1.0
   ```
   The **Release** workflow builds the installer, signs it, and publishes the release with `latest.json`. Every installed Lumina then offers the update.

To build signed artifacts locally, set `TAURI_SIGNING_PRIVATE_KEY` (the key file's contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` before `npm run build`.

## Project layout

```
ui/                 front end (vanilla JS, glass CSS, i18n, mock backend)
src-tauri/src/
  scanner.rs        parallel Win32 scanner, size tree, top-N files
  junk.rs           junk categories, presets, cleaning
  dupes.rs          duplicate finder (BLAKE3)
  insights.rs       diagnosis + health score
  throttle.rs       CPU limiter, EcoQoS
  scheduler.rs      Task Scheduler integration
  updater.rs        GitHub auto-update
  system.rs         drives, Recycle Bin, protected paths, system tools
```

## License

Lumina is **free for non-commercial use**. You may use, share and modify it freely, but you may **not sell it or charge for it** in any form, and you **must credit the author** (Trowee) in any copy or fork. See [LICENSE](LICENSE) for the full terms. The license is source-available, not OSI open source.

## Credits

Created by **[Trowee](https://github.com/Trowee)**.

Built with **[Claude](https://claude.com) (Anthropic)** using **Claude Code**, from the first line of Rust to the glass UI.
