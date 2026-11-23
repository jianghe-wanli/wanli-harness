# wanli-desktop

The desktop interface of wanli-harness: an Electron app whose windows drive
harness processes over the serve protocol (`../src/core/protocol.ts`). The app
holds no agent logic and makes no model requests itself.

On Windows the harness processes run inside WSL2, where the Linux sandbox
works unchanged. The app starts them with `wsl.exe`; when WSL2 is missing it
says so and starts nothing. On Linux it starts them directly.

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
