# wanli-desktop

The desktop interface of wanli-harness: an Electron app whose windows drive
harness processes over the serve protocol (`../src/core/protocol.ts`). The app
holds no agent logic and makes no model requests itself.

On Windows the harness processes run inside WSL2, where the Linux sandbox
works unchanged. The app starts them with `wsl.exe`; when WSL2 is missing it
says so and starts nothing. On Linux it starts them directly.

WSL2 is the default and stays the default. Settings has a second engine for
Windows 11, the native sandbox (Microsoft MXC process container): the harness
then runs as a Windows process from `resources/runtime-win/` and confines
commands with MXC. It is weaker than WSL2 (a program in it can capture the
screen, clear the clipboard and find a window by title, and MXC sends
Microsoft diagnostic data that Wanli cannot turn off), so it is only ever
chosen by hand, and only after the notice has been confirmed. The
confirmation is the one `wanli native-sandbox acknowledge` records
(`~/.wanli/native-sandbox.json` of the Windows user): the main process runs
that command of the bundled kernel, and only after a second confirmation in a
system message box that the page does not draw, so the renderer cannot record
it on its own. Switching
back to WSL2 keeps the confirmation; "撤回确认" withdraws it. The two engines
keep separate sessions (WSL home and Windows home): a session opened in one
is not reopened in the other. When native is
chosen but cannot start, the status bar and a banner give the reason,
commands are refused rather than run unconfined, and the banner offers
switching back to WSL2. Nothing switches engines on its own.

## Long-term memory

"记忆" in the sidebar shows the user-level memory and the memory of one
project: `MEMORY.md` and the topic files of each. Files can be read,
edited, created and deleted there; a change applies to sessions started
afterwards. The renderer has no file access: it calls
`window.wanli.memory`, the main process validates the request and passes
it to a `wanli serve` process of that project (`memory/list`,
`memory/read`, `memory/write`, `memory/delete`), and the kernel's memory
store does the work, with the same limits and checks as the CLI's
`/memory`. Content is shown as plain text, never rendered. A save or delete
is refused when the file changed since it was loaded.

When the model wants to change memory, the usual approval card appears and
says which scope and file it is about. For user-level memory the card has
no "always allow" buttons: the kernel asks for it every time.

## Layout and ownership

```
src/shared/api.ts     contract between main process and renderer (contract-owned)
src/main/             Electron main process: windows, harness processes, settings, key storage
src/preload/          exposes `DesktopApi` as `window.wanli`
src/renderer/         the interface (React)
design/               the approved design: four HTML mockups, their stylesheet and screenshots
build/, scripts/, electron-builder.yml   packaging (Windows installer, bundled Linux runtime)
```

`src/main` and `src/renderer` never import each other; both import
`src/shared`. Types of the protocol come from `../src/core` as type-only
imports. The renderer runs with `contextIsolation` on and no Node access.

`design/style.css` imports font files that are not in this folder (Inter
Variable and Noto Sans SC); the renderer bundles its own copies.

## Commands

```sh
npm install
npm run dev      # start the app from source
npm run check    # typecheck + tests
npm run build    # bundle main, preload and renderer into out/
```

## Packaging

```sh
npm ci                 # at the repository root: the kernel build needs it
cd desktop && npm ci
npm run dist:linux     # release/Wanli-<version>-x86_64.AppImage
npm run dist:win       # release/Wanli-Setup-<version>-x64.exe (run on Windows)
```

Each `dist:*` script bundles the app (`npm run build`), prepares the bundled
runtime (`npm run runtime`) and runs electron-builder with
`electron-builder.yml`. Nothing is signed and nothing is published. The
Windows installer is an NSIS installer for the current user; SmartScreen
warns about it because it is unsigned. Building it on Linux needs Wine, so it
is built by the `desktop` GitHub Actions workflow on `windows-latest` and
uploaded as the `wanli-windows-installer` artifact of the run. The same
workflow unpacks that installer on Linux and starts the runtime inside it,
builds the AppImage, and runs `npm run check` and `npm run check:packaging`
(type check and tests of `scripts/`).

To download installers, run the `desktop` workflow by hand (Actions → desktop →
Run workflow). Those runs keep `wanli-windows-installer` and
`wanli-linux-appimage` for 3 days. Push and pull request runs keep the Windows
installer for 1 day and do not upload the AppImage, so the repository stays
within the 500 MB artifact storage of a free private repository.

### What the installer contains

- Electron, and `resources/app.asar` with `out/` (main, preload, renderer),
  `package.json` and the production dependencies. No sources, design files
  or scripts.
- `resources/runtime/`, the same on Windows and Linux:

  ```
  manifest.json          version, entry points and the SHA-256 of every other file
  node/bin/node          Node.js for Linux x64, the pinned official build
  node/LICENSE
  kernel/package.json    name, version and runtime dependencies of the harness
  kernel/dist/           the root `npm run build` output, without .d.ts and .map files
  kernel/node_modules/   runtime dependencies only, installed from the root lock file
  ```

  A harness process is `node/bin/node kernel/dist/bin.js <arguments>`. On
  Windows the directory is copied into the WSL distribution first; files
  copied from a Windows disk have no executable bit, so the paths in
  `manifest.executables` need `chmod +x` there.

`manifest.version` is `<kernel version>-<first 12 hex digits of a digest over
all files>`: it changes exactly when a file of the runtime changes and is safe
as a directory name. `manifest.files` lets a copy be checked against the
original.

- `resources/runtime-win/`, Windows installer only, used by the native
  engine: `node/node.exe` (Node.js 24.23.0 for Windows x64, 87 MB; MXC needs
  Node 24.21 or later), the same kernel and runtime dependencies, and
  `@microsoft/mxc-sdk@1.1.0` cut down to what Windows x64 loads: its
  JavaScript, `bin/x64/mxc_ffi.dll` and `bin/x64/wxc-exec.exe`, and of its
  dependencies `koffi` with the one Windows x64 binary and `semver`
  (21 MB of the package's 114 MB; `node-pty` and the other platforms'
  binaries are left out). 112 MB unpacked in total, with its own
  `manifest.json`.

### Preparing the runtime

`npm run runtime` (`scripts/prepare-runtime.ts`) writes `release/runtime/`:

1. downloads `node-v<version>-linux-x64.tar.gz` from nodejs.org and refuses it
   unless its SHA-256 equals the one pinned in `scripts/lib/runtime.ts`
   (`WANLI_NODE_MIRROR` changes the download host, not the check); the archive
   is cached in `release/.cache/`;
2. rebuilds the kernel with `npm run build` at the repository root
   (`--skip-kernel-build` keeps the existing `dist/`);
3. installs the runtime dependencies with
   `npm ci --omit=dev --ignore-scripts` from the root lock file;
4. writes the manifest and, on Linux x64, starts the bundled kernel with the
   bundled Node (`--version` and `--help`, with an empty environment).

`npm run runtime:verify -- [directory]` checks a runtime directory against its
manifest (default `release/runtime`) and runs the same start-up test;
`--require-run` fails where the binary cannot be executed. electron-builder
runs the manifest check on the packed app (`scripts/after-pack.mjs`), so an
installer cannot be produced with a missing or altered runtime.

`npm run runtime:win` (`prepare-runtime.ts --windows x64|arm64`) writes
`release/runtime-win/` the same way: `node.exe` and the Node.js licence are
downloaded and compared with the hashes in `WINDOWS_NODE_RELEASE`, and the
SDK is installed from `scripts/native-sdk/package-lock.json` with
`--ignore-scripts` and copied file by file through the list in
`shipsSdkFile`. `npm run dist:win` prepares both runtimes. The `native-windows`
job of the workflow prepares it on `windows-11-arm`, the only hosted runner
with a process container, and drives the desktop's launcher and connection
manager against real MXC (`src/main/native.real.test.ts`,
`WANLI_DESKTOP_MXC_REAL=1`); it uploads nothing.

To move to another Node.js version, change `NODE_RELEASE` in
`scripts/lib/runtime.ts`: the version and the hash of the `linux-x64.tar.gz`
line of that release's `SHASUMS256.txt`.

### Linux: the sandbox is not optional

The start script electron-builder puts into an AppImage adds `--no-sandbox`
when the host has no unprivileged user namespaces, which would run the
interface without Chromium's sandbox. `scripts/after-pack.mjs` therefore moves
the Electron executable to `wanli-desktop-bin` and installs a launcher in its
place that refuses to start with `--no-sandbox`, `--disable-sandbox` or
`ELECTRON_DISABLE_SANDBOX`, and says how to enable user namespaces. The
harness's own sandbox (bubblewrap) needs them as well.

### No debugger in an installed app

A debugger attached to the page or to the main process can do everything the
interface can, approving calls included. The main process refuses to start
with `--remote-debugging-port` or `--remote-debugging-pipe`. Node's own
`--inspect` and `--inspect-brk` open their port before any code of the app
runs, so `scripts/after-pack.mjs` turns them off in the Electron binary
(fuses), together with `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE` and loading the
app from anywhere but `app.asar`. `npm run dev` is not affected.

An AppImage downloaded from a workflow artifact has lost its executable bit:
`chmod +x Wanli-*.AppImage`.

`build/icon.svg` is the source of `build/icon.png` (Linux) and
`build/icon.ico` (Windows).
