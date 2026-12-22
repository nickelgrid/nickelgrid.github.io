# The NickelGrid website

A static site: `index.html` (what the mod is), `widgets.html` (the widget
packs) and `install.html` (the installer). No build step, no external requests; served as it is by GitHub Pages
at https://nickelgrid.github.io.

## The installer

In Chrome or Edge on a computer, `install.js` uses the File System Access API
(`showDirectoryPicker`) on the Kobo's drive:

- **Checks** `.kobo/version` for the model, the Kobo software version (each
  package's `from` and `below` in the manifest, with a warning for versions not in `tested_firmware`) and a colour
  screen; whether a package is already waiting in `.kobo` (ours: just eject;
  another one: eject and let it install first); and the mod's state in
  `.adds/nickelgrid` (installed version, `disable`, `safe-mode`,
  `uninstall-now`).
- **Install / Update** downloads the package for that software (`KoboRoot.tgz` for
  4.23 and later, `Kobo.tgz` for 5.18 and later, Tolinos included), checks its size and SHA-256 against
  `files/manifest.json`, writes it to `.kobo` under the same name and records the
  version in `.adds/nickelgrid/installed-version`. On a first install it can
  write a `config` that starts with the widget grid (`[layout] style=custom`;
  the mod then writes its starting `home.json`) and copy a picture as the
  wallpaper. An existing `config` is only changed for the wallpaper line.
- **Widget packs** come from `files/widgets/packs.json`. The installer offers
  them as a step of every install, and on their own under Manage. Each widget is
  checked against its checksum and copied to `.adds/nickelgrid/widgets/<name>`;
  a copy that differs is kept as `.old`, and removing a widget leaves its
  `state.json`. The step only shows once the release in `files/manifest.json` is
  at least the `needs` version in `packs.json`. `install.html?add=pets` starts
  with that pack ticked.
- **Turn off / on** creates or deletes `disable`. Turning on also clears
  safe mode (`safe-mode`, `.safe-mode-build`, `.starts`).
- **Remove** writes `uninstall-now` (NickelHook removes the mod at the next
  start), deletes our own package if it is still waiting in `.kobo`, and can
  delete everything else in `.adds/nickelgrid`.

Other browsers get the manual steps and links to both packages.

## Releasing

Builds come from the mod's repo,
[nickelgrid/nickelgrid](https://github.com/nickelgrid/nickelgrid). With this
repo checked out next to it, run there:

```
wsl -d Ubuntu-24.04 -u root --cd . -- bash release.sh 0.1.0
```

It builds with that version, checks each package holds only the
plugin, and writes `files/Kobo.tgz`, `files/KoboRoot.tgz` and
`files/manifest.json` here, along with the widget packs in `files/widgets`
(`python release-widgets.py` there does only the packs; their pictures are in
`img/widgets`). Then commit and push this repo; GitHub Pages
publishes it at https://nickelgrid.github.io.

## Trying it locally

The File System Access API needs a secure context; `localhost` counts:

```
python -m http.server 8000
```

then open <http://localhost:8000/install.html> in Chrome or Edge.
