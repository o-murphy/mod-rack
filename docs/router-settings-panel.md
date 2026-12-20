# Router settings panel

Status: **approved by the owner** (decisions in section 8). Implementation follows section 7, one commit per step. The UI prototype (agreed with the owner, mock data) is
`web/experiments/router-settings-prototype.html`; the backend it talks to already exists (`/_rack/config`, config commands).

## 1. Goal

Change the router's configuration from the phone instead of editing `config.toml` over SSH:

- the routing mode and `filter_gui_controls`,
- the hardware: switched-off ports, `join_inputs` / `join_outputs`,
- the plugin whitelist: remove a plugin, add one that is installed in MOD (typically one just downloaded from Patchstorage on MODEP),
  and per plugin: switched-off ports, `join_inputs`, `join_outputs`.

Not in scope: editing `name` / `category` of a plugin, the MOD server URL, ports of the web app (those are command line / installer
options), authentication (see section 9).

## 2. Where it lives

A panel (full-screen sheet, like the log and the graph) opened from the router chip in the footer (`Router: server · patchbay`).
The chip is shown only when a config exists (`/_rack/info` answered or a legacy router answered), so the panel exists exactly when there is
something to configure. In mode `off` there is no config, no chip, no panel.

Four tabs, as in the prototype:

| Tab | Content |
|---|---|
| Routing | the four routing modes with one-line explanations, `filter_gui_controls`, a note on who links the cables (patchbay = you; Jacks editable) |
| Hardware | capture / playback ports (tap = switch off), `join_inputs`, `join_outputs` (applied live) |
| Plugins | search and category chips; "In MOD, outside the whitelist" with `+ Add`; the whitelist with a thumbnail, expandable per plugin: ports, join switches, remove |
| Changes | what will be written, as a diff; the footer shows `N unsaved`, **Discard** and **Save** |

Plugin thumbnails: `GET /effect/image/thumbnail.png?uri=<uri>` (the same endpoint the rack uses).

## 3. Data and protocol (all exists)

Read: the config arrives from the host (`createHostConfigSource`, WebSocket `/_rack/ws`, also `GET /_rack/config`). Its payload:

```
{ event: "config", path, can_save, dirty, restart_required, mode, routing_modes,
  rack: { routing_mode, filter_gui_controls },
  hardware: { disable_ports, join_inputs, join_outputs },
  plugins: [{ name, uri, category, disable_ports, join_inputs, join_outputs }], error }
```

Write: `PUT /_rack/config` (or the same frames over the WebSocket), one command per request:

| Command | Effect |
|---|---|
| `config_set` `{ rack: {...} }` | merged and validated; a new `routing_mode` re-routes the graph at once |
| `config_set` `{ hardware: {...} }` | merged and validated; applied at once (the engine rebuilds the hardware slots and re-routes); `restart_required` is still sent (the Python protocol) and ignored by the panel |
| `plugin_allow` `{ plugin: {...} }` | adds a plugin (ignored if the URI is there) |
| `plugin_deny` `{ uri }` | removes it |
| `plugin_set` `{ uri, fields }` | changes fields of a whitelisted plugin |
| `config_save` | writes the file (needs `can_save`: not the example config that ships with the program) |

Validation is the pydantic port, so errors come back in the same words as before (`error` in the next `config` frame). Every change is
broadcast to all clients: all open browsers (and the engine in `client` mode) follow.

The list "installed in MOD, outside the whitelist" is `/effect/list` minus the whitelist. A new whitelist entry takes `name`, `uri` and
`category` from the `/effect/list` entry (`brand` is ignored by the schema).

## 4. Draft, Save, Discard

The panel edits a **local draft** of the config. Nothing is sent until **Save**:

1. the draft is diffed against the last config the host sent (a pure function, unit-tested: `diffConfig(base, draft) -> commands[]`),
2. the commands are sent in order (`config_set` rack, `config_set` hardware, `plugin_deny`, `plugin_allow`, `plugin_set`),
3. then `config_save` if `can_save`; if not (the example config), the changes stay in the running router only and the panel says so.

**Discard** drops the draft. If the host sends a different config while a draft exists ("changed elsewhere": another browser saved), the
panel shows a banner and offers **Reload** (drop the draft) or **Keep editing** (the diff is recomputed against the new base).

## 5. What applies when

| Change | Applies |
|---|---|
| routing mode | at once (the graph is re-routed seamlessly) |
| `filter_gui_controls` | the router reads it when it takes a plugin's control ports (`engine.ts`), so it applies to plugins added after the change |
| whitelist add / remove | from now on (a removed plugin is dropped by the router the next time it is added; an added one is kept) |
| per-plugin ports and join | at once (decision 8.2: `applyConfig` re-routes when plugins changed, as for the mode) |
| hardware (ports, join) | at once (decision 8.1: the engine recomputes the hardware slots and re-routes) |

## 6. Modes

- `server` (the host runs the router): the panel edits the host config; the host applies it.
- `client` (the host serves the config, this browser runs the engine): the same; `applyConfig` hands the new config to the browser engine, so
  the hardware caveat is the same (a reload of the page).
- `off`: no panel.

## 7. Implementation steps (after approval)

Status: steps 0-5 done (`web/src/js/settings.ts`), step 6 done against mod-desktop on Chromium (two browsers; hardware change re-routed live; a plugin added outside the whitelist stays after `+ Add` and Save); still open: the MODEP build run and Firefox.

0. **Engine**: live hardware settings and re-route on plugin changes (`engine.applyConfig`, `config-service`), tests.
1. **Model** (`core/config-edit.ts`, DOM-free): `diffConfig`, whitelist helpers (`outsideWhitelist(installed, config)`), tests on the golden configs.
2. **Shell**: the sheet, the tabs, the footer (`N unsaved`, Discard, Save), the chip opens it; Routing tab.
3. **Plugins tab**: whitelist, search / categories, expand, join and port switches, thumbnails, `+ Add`, remove.
4. **Hardware tab**: ports from the hardware list the UI already has (`st.hw`), join switches (no restart notice: applies live).
5. **Changes tab** and the "changed elsewhere" banner.
6. **Live check** against a MOD (mod-desktop and the MODEP build): add a downloaded plugin, switch a port off, change the mode with the Jacks view open;
   two browsers at once.
7. Docs: README, BACKLOG, this file.

Tests: the model with unit tests; the command order and error display with a fake host; a Playwright pass on a phone width, Chromium and Firefox.

## 8. Decisions

1. **Hardware changes apply live.** The engine keeps every hardware port it was told about (not only the enabled ones), and on a new config recomputes the
   port lists and `joinPorts` of the two hardware slots and re-routes (`reconnectSeamless`). The "restart needed" machinery (`restart_required`, the
   Restart button) is not built; the notice stays only for a router that cannot do it (never, after this step). This is the backlog item "Apply hardware config live".
2. **Per-plugin changes re-route** (ports, join, whitelist changes), like a mode change.
3. **Save without a writable file** (the shipped example config): the changes apply to the running router only, with a clear note.
4. **Host.** First version: the panel talks to the host the page came from (`/_rack/*` on the same origin), whether MOD is on the same machine or not
   (`--server`). A page served from one host with the router on another needs a router address setting, CORS and a token: part of the security work
   (BACKLOG, Security), not of this version.
5. Banks / Patchstorage: the panel only lists what `/effect/list` returns; it does not download plugins (that is MOD-UI's own UI).

## 9. Risks and limits

- **No authentication.** `PUT /_rack/config` is open to anyone who can reach the port (BACKLOG, Security). The panel makes this easier to
  use, so the token / localhost-by-default work should come with it or before it.
- **A removed whitelist entry** makes the router remove that plugin from MOD when it is next added; the panel must say so before Save.
- Two people editing at once: last Save wins; the banner (section 4) limits surprises.
- Applying hardware settings live re-routes the graph (a short glitch while links are swapped; `reconnectSeamless` swaps seamlessly).
