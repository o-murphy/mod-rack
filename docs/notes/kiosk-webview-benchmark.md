# Kiosk WebView benchmark (Chromium vs Tauri / WebKitGTK)

Question: can a lighter system WebView (Tauri 2 on WebKitGTK) replace a kiosk Chromium for the mobile web UI on a
Raspberry Pi box (sway / cage kiosk)? Measured 2026-12 in a cloud container, **not on a Pi**.

## Setup

- Page: `web/experiments/rack-jacks-prerender.html` (the Rack / Jacks prerender), window 390x800, measured ~7-8 s after load, idle.
- Memory = **PSS** summed over the process tree (`/proc/<pid>/smaps_rollup`), RSS shown for reference.
- Tauri: minimal Tauri 2 app (release, `opt-level = "s"`, lto, `panic = "abort"`, strip) with the page embedded as `frontendDist`.
- Chromium: Playwright's Chromium build, `--kiosk` (`--ozone-platform=wayland` for the Wayland runs).
- X11 = Xvfb (software render). Wayland = `sway` headless (pixman) and `cage`.
- Host: x86_64, Ubuntu 24.04, 16 GB RAM, no GPU.

## Results

| Configuration | PSS | RSS | Processes |
|---|---|---|---|
| Chromium kiosk, X11 | 374 MB | 967 MB | 11 |
| Tauri (WebKitGTK), X11 | 346 MB | 495 MB | 3 |
| Chromium kiosk, Wayland (sway) | 398 MB | 976 MB | 11 |
| Tauri (WebKitGTK), Wayland (sway) | 395 MB | 537 MB | 3 |
| Tauri under `cage` (whole tree) | 407 MB | 550 MB | 4 |

- Compositors alone: `sway` ~15-19 MB PSS, `cage` ~+11 MB.
- Blank page: Chromium 367 MB, plain GTK + WebKit window 267 MB; the UI adds ~7 MB in Chromium but ~90 MB in WebKitGTK
  (likely software rendering of gradients / shadows, unconfirmed).
- Disk: Tauri binary **3.4 MB**, but it needs system WebKitGTK (`libwebkit2gtk-4.1` ~93 MB + JavaScriptCore ~32 MB +
  GTK ~10 MB installed). Playwright's Chromium is 392 MB.

## Conclusions

- Resident memory (PSS) is **about the same** (0-8 % apart, equal on Wayland). Tauri/WebKitGTK wins on process count, RSS and
  disk, not on RAM. "Cheaper than kiosk Chromium" is **not** confirmed for memory.
- ~350-400 MB for the UI alone does not fit a Pi Zero 2 (512 MB) next to mod-host / JACK. A Zero 2 needs a lighter path
  (the Qt `gui.py` on eglfs, or a native renderer); Qt was not measured. Pi 4/5 are fine.
- `sway` vs `cage` is not decided by memory; `cage` is simpler for a single-app kiosk.

## Caveats (why this is not a Pi number)

- x86 with software rendering, not ARM + V3D; the WebKit rendering cost may differ a lot on a GPU.
- The **X server itself was not counted** in the X11 runs (Xvfb is outside the app tree), while the Wayland runs list the
  compositor separately. A real Xorg adds tens of MB, so "X11 is lighter" is **not** established.
- Chromium here is Playwright's build, not Debian's `chromium` package.
- Idle only: no interaction, no mod-host / JACK running alongside.
- Touch / gestures were not tested (no touch device). The UI uses tap, scroll, 350 ms hold-to-drag and tap-tap only
  (no pinch), which WebKitGTK exposes the same way on X11 and Wayland; kinetic scrolling and touch precision depend on the panel and libinput.

## Decision so far

- Direction: **Tauri with the system WebKitGTK** for the box UI. X11 vs Wayland is **open**; Raspberry Pi OS Bookworm defaults to Wayland.
  `GDK_BACKEND=x11|wayland` switches it without changing the UI, so the choice can wait.

## Open / next

- [ ] Re-measure on the real Pi (same method; PSS of the whole tree incl. the compositor / X server), both X11 and Wayland.
- [ ] Touch test on the real panel (tap, scroll, 350 ms hold-drag, tap-tap), X11 vs Wayland.
- [ ] Measure the Qt `gui.py` on eglfs as the light option for a Pi Zero 2.
- [ ] Check whether the MODEP image already ships `libwebkit2gtk-4.1` (otherwise ~135 MB extra on disk).
