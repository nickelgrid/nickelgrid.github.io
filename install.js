// The NickelGrid installer.
//
// Chrome and Edge can write to a drive the user picks (the File System Access
// API), so the whole install happens here: check the Kobo, copy the mod to
// .kobo (KoboRoot.tgz for Kobo software 4, Kobo.tgz for 5.18 and later; the Kobo installs it
// and restarts), and write a starting config to .adds/nickelgrid. Other
// browsers get the files and instructions to copy one by hand.
//
// The mod itself reads these files in .adds/nickelgrid (see src/safety.cc):
//   uninstall-now   NickelHook removes the mod at the next start
//   disable         the mod stays installed but off
//   safe-mode       written by the mod when Home failed to start 3 times
//   .starts, .safe-mode-build   its crash counter and the build it stopped
// The packages and their checksums come from files/manifest.json, written by
// release.sh, so everything is served from this site (no CORS). The widget packs
// come from files/widgets/packs.json, written by release-widgets.py; each widget
// is a folder in .adds/nickelgrid/widgets.

'use strict';

const MOD_DIR = ['.adds', 'nickelgrid'];
const WIDGETS_DIR = [...MOD_DIR, 'widgets'];

// The last part of the hardware id in .kobo/version, and the model it is.
const MODELS = {
  '310': 'Kobo Touch A/B', '320': 'Kobo Touch C', '330': 'Kobo Glo', '340': 'Kobo Mini',
  '350': 'Kobo Aura HD', '360': 'Kobo Aura', '370': 'Kobo Aura H2O', '371': 'Kobo Glo HD',
  '372': 'Kobo Touch 2.0', '373': 'Kobo Aura ONE', '374': 'Kobo Aura H2O Edition 2',
  '375': 'Kobo Aura Edition 2', '376': 'Kobo Clara HD', '377': 'Kobo Forma',
  '378': 'Kobo Aura H2O Edition 2', '379': 'Kobo Aura Edition 2', '380': 'Kobo Forma',
  '381': 'Kobo Aura ONE Limited Edition', '382': 'Kobo Nia', '383': 'Kobo Sage',
  '384': 'Kobo Libra H2O', '386': 'Kobo Clara 2E', '387': 'Kobo Elipsa', '388': 'Kobo Libra 2',
  '389': 'Kobo Elipsa 2E', '390': 'Kobo Libra Colour', '391': 'Kobo Clara BW',
  '393': 'Kobo Clara Colour', '395': 'Kobo Clara BW',
};
const COLOUR_MODELS = new Set(['390', '393']);

const state = {
  manifest: null,  // files/manifest.json
  root: null,      // the Kobo's drive
  kobo: null,      // what inspect() found
  pictures: [],    // Files, the pictures the user picked
  wallpaper: null, // the one of them to use
  packs: null,     // files/widgets/packs.json, when this release can run them
  adding: new URLSearchParams(location.search).get('add'), // a pack chosen on the Widgets page
  withInstall: false, // the widgets step is part of an install
};

const $ = (id) => document.getElementById(id);

// --- steps

const STEPS = ['ready', 'connect', 'device', 'widgets', 'working', 'done', 'manual'];
const STEPPER = ['ready', 'connect', 'device', 'widgets', 'working', 'done'];

function show(step) {
  for (const s of STEPS) $('step-' + s).hidden = s !== step;
  const at = STEPPER.indexOf(step);
  $('stepper').hidden = at < 0;
  for (const li of $('stepper').children) {
    const i = STEPPER.indexOf(li.dataset.step);
    li.className = i < at ? 'done' : i === at ? 'now' : '';
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setError(id, message) {
  const el = $(id);
  el.textContent = message || '';
  el.hidden = !message;
}

// --- files on the Kobo

async function dirAt(root, parts, create) {
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

// The file at path, or null when it (or a folder on the way) is missing.
async function fileAt(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    const handle = await dir.getFileHandle(path[path.length - 1]);
    return await handle.getFile();
  } catch (e) {
    if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return null;
    throw e;
  }
}

async function readText(root, path) {
  const f = await fileAt(root, path);
  return f ? await f.text() : null;
}

async function exists(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    const name = path[path.length - 1];
    for await (const key of dir.keys()) if (key === name) return true;
    return false;
  } catch (e) {
    if (e.name === 'NotFoundError') return false;
    throw e;
  }
}

// Writes data (a string, Blob or ArrayBuffer) to path, making folders as
// needed. The browser writes a temporary file and swaps it in on close, so a
// failed write leaves the old file as it was.
async function writeFile(root, path, data) {
  const dir = await dirAt(root, path.slice(0, -1), true);
  const handle = await dir.getFileHandle(path[path.length - 1], { create: true });
  const out = await handle.createWritable();
  try {
    await out.write(data);
    await out.close();
  } catch (e) {
    await out.abort().catch(() => {});
    throw e;
  }
}

async function removeFile(root, path) {
  try {
    const dir = await dirAt(root, path.slice(0, -1), false);
    await dir.removeEntry(path[path.length - 1]);
  } catch (e) {
    if (e.name !== 'NotFoundError') throw e;
  }
}

// Removes a folder's contents one by one: removeEntry's recursive option can
// fail on the Kobo's FAT drive. keep: names to leave in place.
async function clearDir(dir, keep = []) {
  const names = [];
  for await (const [name] of dir.entries()) if (!keep.includes(name)) names.push(name);
  for (const name of names) {
    let sub = null;
    try { sub = await dir.getDirectoryHandle(name); } catch { /* a file */ }
    if (sub) await clearDir(sub);
    await dir.removeEntry(name);
  }
}

async function sha256(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// --- pictures for the wallpaper

// What the mod opens (src/input.h): it skips larger ones.
const pictureLimit = (f) => (f.type === 'image/png' ? 16 : 32) * 1024 * 1024;
const samePicture = (a, b) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

function addPictures(files) {
  const good = files.filter((f) => /^image\/(png|jpeg)$/.test(f.type));
  const fits = good.filter((f) => f.size <= pictureLimit(f));
  for (const f of fits) if (!state.pictures.some((p) => samePicture(p, f))) state.pictures.push(f);
  state.wallpaper = state.wallpaper || state.pictures[0] || null;
  setError('device-error', good.length < files.length ? 'Only PNG and JPEG pictures can be added.'
    : fits.length < good.length ? 'A picture can be up to 16 MB as PNG, or 32 MB as JPEG.' : '');
  renderPictures();
}

function renderPictures() {
  const list = $('wallpaper-list');
  list.replaceChildren(...state.pictures.map((f) => {
    const li = document.createElement('li');
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'picture';
    use.title = f.name;
    use.setAttribute('aria-label', `Use ${f.name} as the wallpaper`);
    use.setAttribute('aria-pressed', String(f === state.wallpaper));
    const img = document.createElement('img');
    img.alt = '';
    img.src = URL.createObjectURL(f);
    img.onload = img.onerror = () => URL.revokeObjectURL(img.src);
    use.append(img);
    use.addEventListener('click', () => {
      state.wallpaper = f;
      renderPictures();
      list.children[state.pictures.indexOf(f)].firstChild.focus();
    });
    const drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'file-clear';
    drop.textContent = 'Remove';
    drop.setAttribute('aria-label', `Remove ${f.name}`);
    drop.addEventListener('click', () => {
      state.pictures = state.pictures.filter((p) => p !== f);
      if (state.wallpaper === f) state.wallpaper = state.pictures[0] || null;
      renderPictures();
    });
    li.append(use, drop);
    return li;
  }));
  const n = state.pictures.length;
  list.hidden = !n;
  $('wallpaper-note').hidden = n < 2;
  $('wallpaper-name').textContent = n ? 'Add more pictures' : 'Choose pictures, or drop them here';
}

// A name that is safe on the Kobo's drive and in the config.
function pictureName(file) {
  const base = file.name.normalize('NFC').replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{M}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return [([...base].slice(0, 60).join('').trim() || 'picture'), file.type === 'image/png' ? '.png' : '.jpg'];
}

async function sameBytes(a, b) {
  return a.size === b.size && await sha256(await a.arrayBuffer()) === await sha256(await b.arrayBuffer());
}

// Copies the pictures into the mod's folder and returns their names there. One
// that is already on the Kobo isn't copied again, and none is written over.
async function writePictures(root, pictures, step) {
  const names = new Map();
  for (const [i, f] of pictures.entries()) {
    step(pictures.length > 1 ? `Copying picture ${i + 1} of ${pictures.length}…` : 'Copying your picture…');
    const [base, ext] = pictureName(f);
    for (let n = 1; ; n++) {
      const name = n > 1 ? `${base} ${n}${ext}` : base + ext;
      const there = await fileAt(root, [...MOD_DIR, name]);
      if (there && !await sameBytes(there, f)) continue;
      if (!there) await writeFile(root, [...MOD_DIR, name], f);
      names.set(f, name);
      break;
    }
  }
  return names;
}

// --- the mod's config (an ini file without an extension)

// Sets key=value in [section] of an ini text, adding either when missing.
function iniSet(text, section, key, value) {
  const lines = text ? text.replace(/\r\n/g, '\n').split('\n') : [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().toLowerCase() === `[${section}]`) { start = i; break; }
  }
  if (start < 0) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(`[${section}]`, `${key}=${value}`, '');
    return lines.join('\n');
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) { end = i; break; }
  }
  for (let i = start + 1; i < end; i++) {
    const m = lines[i].match(/^\s*([^=;#\s]+)\s*=/);
    if (m && m[1].toLowerCase() === key) {
      lines[i] = `${key}=${value}`;
      return lines.join('\n');
    }
  }
  let at = end;
  while (at > start + 1 && lines[at - 1].trim() === '') at--;
  lines.splice(at, 0, `${key}=${value}`);
  return lines.join('\n');
}

// Whether version a is b or later. A version that isn't numbers is someone's
// own build: take it as new.
function atLeast(a, b) {
  const parse = (v) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v || '') || []).slice(1).map(Number);
  const x = parse(a), y = parse(b);
  if (!x.length) return true;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

// The package for a Kobo's software, or null when there is none.
function packageFor(firmware) {
  if (!state.manifest || !/^\d+\.\d+\.\d+/.test(firmware)) return null;
  return state.manifest.packages.find((p) => atLeast(firmware, p.from) && !atLeast(firmware, p.below)) || null;
}

// --- the Kobo

function parseVersion(text) {
  const f = text.trim().split(',');
  if (f.length < 6) return null;
  const id = f[5].trim().slice(-3);
  return {
    firmware: f[2].trim(),
    major: parseInt(f[2], 10),
    model: MODELS[id] || 'Unknown',
    colour: COLOUR_MODELS.has(id),
  };
}

async function inspect(root) {
  const version = await readText(root, ['.kobo', 'version']);
  if (version === null) return { error: 'notkobo' };
  const v = parseVersion(version);
  if (!v) return { error: 'notkobo' };

  const k = { ...v };
  k.modFolder = await exists(root, MOD_DIR);
  k.installedVersion = (await readText(root, [...MOD_DIR, 'installed-version']))?.trim() || null;
  k.disabled = await exists(root, [...MOD_DIR, 'disable']);
  k.safeMode = await readText(root, [...MOD_DIR, 'safe-mode']);
  k.removing = await exists(root, [...MOD_DIR, 'uninstall-now']);
  k.hasConfig = await exists(root, [...MOD_DIR, 'config']);

  // A package already waiting in .kobo: ours (just eject), or someone else's.
  k.package = packageFor(k.firmware);
  const pending = k.package && await fileAt(root, ['.kobo', k.package.file]);
  k.pending = null;
  if (pending) {
    const same = pending.size === k.package.size
      && await sha256(await pending.arrayBuffer()) === k.package.sha256;
    k.pending = same ? 'ours' : 'other';
  }

  // Our widgets already there: 'same', or 'other' for another version or one
  // that has been edited.
  k.widgets = {};
  for (const w of allWidgets()) {
    const files = await Promise.all(w.files.map((f) => fileAt(root, [...WIDGETS_DIR, w.id, f.name])));
    if (files.every((f) => !f)) continue;
    let same = true;
    for (const [i, f] of files.entries())
      same = same && !!f && f.size === w.files[i].size && await sha256(await f.arrayBuffer()) === w.files[i].sha256;
    k.widgets[w.id] = same ? 'same' : 'other';
  }
  return k;
}

// --- rendering what we found

const ICONS = {
  good: '<svg viewBox="0 0 26 26" aria-hidden="true" fill="none" stroke="#1f6b3a" stroke-width="2.2"><circle cx="13" cy="13" r="11"/><path d="M8 13.5l3.5 3.5L18.5 9.5"/></svg>',
  warn: '<svg viewBox="0 0 26 26" aria-hidden="true" fill="none" stroke="#b77900" stroke-width="2.2"><path d="M13 3l11 20H2z"/><path d="M13 10v6M13 19.5v.5"/></svg>',
  bad: '<svg viewBox="0 0 26 26" aria-hidden="true" fill="none" stroke="#a3140f" stroke-width="2.2"><circle cx="13" cy="13" r="11"/><path d="M9 9l8 8M17 9l-8 8"/></svg>',
};

function status(kind, title, text) {
  const box = document.createElement('div');
  box.className = 'status ' + kind;
  box.innerHTML = ICONS[kind];
  const p = document.createElement('p');
  const strong = document.createElement('strong');
  strong.textContent = title;
  p.append(strong);
  if (text) p.append(document.createTextNode(text));
  box.append(p);
  return box;
}

function renderDevice() {
  const k = state.kobo;
  const m = state.manifest;
  $('fact-model').textContent = k.model + (k.colour ? ' (colour screen)' : '');
  $('fact-firmware').textContent = k.firmware;
  $('fact-mod').textContent = k.removing ? 'Being removed at the next restart'
    : k.installedVersion ? `Version ${k.installedVersion}${k.disabled || k.safeMode ? ', turned off' : ''}`
    : k.modFolder ? 'Set up before' : 'Not installed';

  const box = $('device-status');
  box.replaceChildren();
  let canInstall = true;

  const pkg = k.package;
  if (m && !pkg) {
    canInstall = false;
    box.append(status('bad', `NickelGrid doesn't run on this Kobo's software.`,
      k.major < 6 ? ' It needs 4.23 or later, or 5.18 or later on a Tolino. Update it first (More, Settings, Device information), then come back.'
        : " This version is newer than NickelGrid knows. Check back for an update."));
  } else if (m && ![...pkg.tested_firmware, ...pkg.emulator_firmware].includes(k.firmware)) {
    box.append(status('warn', `Not tested on ${k.firmware} yet.`,
      ` It may work, but some parts could be missing if Kobo changed Home in this version. If Home fails to start, the mod switches itself off.`));
  } else if (m && !pkg.tested_firmware.includes(k.firmware)) {
    box.append(status('warn', `Not tested on a real Kobo with ${k.firmware} yet.`,
      ` It works in an emulator. Keep a backup of your books. If Home fails to start three times in a row, the mod switches itself off.`));
  } else if (m) {
    box.append(status('good', `Ready for this Kobo.`, ` Tested on Kobo software ${k.firmware}. Kobo software 6 is still in beta, so keep a backup of your books.`));
  }

  if (k.pending === 'ours') {
    canInstall = false;
    box.append(status('good', 'NickelGrid is copied and waiting.',
      ' Eject the Kobo and unplug it to finish: it installs the mod and restarts.'));
  } else if (k.pending === 'other') {
    canInstall = false;
    box.append(status('warn', 'Another add-on is waiting to be installed.',
      ` There is already a ${pkg.file} in the .kobo folder. Eject the Kobo, let it install that and restart, then connect it again.`));
  }

  if (k.safeMode) {
    box.append(status('bad', 'NickelGrid switched itself off.',
      ' Home failed to start three times in a row, so the mod turned itself off to keep the Kobo usable. Installing this version, or turning it back on below, tries again.'));
  } else if (k.disabled) {
    box.append(status('warn', 'NickelGrid is turned off.', ' It stays off until you turn it back on below.'));
  }
  if (k.removing) {
    box.append(status('warn', 'NickelGrid is set to be removed.',
      ' Restart the Kobo to finish removing it, or install it again to keep it.'));
  }

  const update = !!k.installedVersion;
  $('install').textContent = update ? (m && k.installedVersion === m.version ? 'Install again' : 'Update') : 'Install';
  $('install').disabled = !canInstall || !m;
  $('start-choice').hidden = k.hasConfig || !canInstall;
  $('install-options').querySelectorAll('fieldset').forEach((f) => { if (f.id !== 'start-choice') f.hidden = !canInstall; });

  const off = k.disabled || !!k.safeMode;
  $('manage').hidden = !k.modFolder || k.removing;
  $('manage-widgets').hidden = !canAddWidgets();
  $('toggle-title').textContent = off ? 'Turn it back on' : 'Turn it off for now';
  $('toggle-text').textContent = off
    ? 'Your Home comes back after a restart, with your layout and settings.'
    : "Kobo's own Home comes back after a restart. Your layout and settings stay as they are.";
  $('toggle').textContent = off ? 'Turn on' : 'Turn off';
  $('remove-confirm').hidden = true;
  setError('device-error', '');
}

// --- widget packs

function allWidgets() { return state.packs ? state.packs.packs.flatMap((p) => p.widgets) : []; }

// On their own, they need a NickelGrid on the Kobo that can run them.
function canAddWidgets() {
  const k = state.kobo;
  return !!state.packs && !!k.installedVersion && !k.removing && !!k.package && atLeast(k.installedVersion, state.packs.needs);
}

function openWidgets(withInstall) {
  state.withInstall = withInstall;
  const box = $('widget-packs');
  box.replaceChildren();
  for (const pack of state.packs.packs) {
    const set = document.createElement('fieldset');
    set.className = 'pack-pick';
    const legend = document.createElement('legend');
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'pack-all';
    legend.append(pack.name, all);
    const grid = document.createElement('div');
    for (const w of pack.widgets) {
      const has = state.kobo.widgets[w.id];
      const label = document.createElement('label');
      label.className = 'widget-pick';
      const img = document.createElement('img');
      img.src = `img/widgets/${w.id}-1.png`;
      img.alt = '';
      img.width = 464; img.height = 257;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = w.id;
      input.checked = !!has || pack.id === state.adding;
      const name = document.createElement('span');
      const strong = document.createElement('strong');
      strong.textContent = w.name;
      name.append(strong);
      if (has) {
        const note = document.createElement('small');
        note.dataset.has = has;
        name.append(note);
      }
      label.append(img, input, name);
      grid.append(label);
    }
    const inputs = [...grid.querySelectorAll('input')];
    all.hidden = inputs.length < 2;
    all.addEventListener('click', () => {
      const on = !inputs.every((i) => i.checked);
      for (const i of inputs) i.checked = on;
      renderWidgets();
    });
    set.append(legend, grid);
    box.append(set);
  }
  $('widgets-lead').textContent = withInstall
    ? 'Pick any you like, or none. You can change this later.'
    : 'Tick the ones you want on your Kobo.';
  renderWidgets();
  show('widgets');
}

function renderWidgets() {
  for (const set of $('widget-packs').children) {
    const inputs = [...set.querySelectorAll('input')];
    set.querySelector('.pack-all').textContent = inputs.every((i) => i.checked) ? 'Select none' : 'Select all';
    for (const i of inputs) {
      const note = i.closest('label').querySelector('small');
      if (note) note.textContent = !i.checked ? 'Will be removed' : note.dataset.has === 'same' ? 'On your Kobo' : 'Will be updated';
    }
  }
  const { add, remove } = widgetChanges();
  $('widgets-go').textContent = state.withInstall ? $('install').textContent : 'Save';
  $('widgets-go').disabled = !state.withInstall && !add.length && !remove.length;
}

// What the ticks mean for this Kobo.
function widgetChanges() {
  const ticked = new Set([...$('widget-packs').querySelectorAll('input:checked')].map((i) => i.value));
  const has = state.kobo.widgets;
  return {
    add: allWidgets().filter((w) => ticked.has(w.id) && has[w.id] !== 'same'),
    remove: allWidgets().filter((w) => !ticked.has(w.id) && has[w.id]),
  };
}

async function writeWidgets(step, { add, remove }) {
  if (add.length) {
    // Everything is downloaded and checked before anything is written.
    step(add.length === 1 ? 'Downloading 1 widget…' : `Downloading ${add.length} widgets…`);
    const files = await Promise.all(add.flatMap((w) => w.files.map(async (f) => {
      const res = await fetch(`files/widgets/${w.id}/${f.name}`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`Couldn't download ${w.name} (error ${res.status}). Reload the page and try again.`);
      const data = await res.arrayBuffer();
      if (data.byteLength !== f.size || await sha256(data) !== f.sha256)
        throw new Error("The download didn't arrive intact. Reload the page and try again.");
      return { path: [...WIDGETS_DIR, w.id, f.name], data, ...f };
    })));
    step('Copying them to the Kobo…');
    // The mod skips a folder without widget.json, so that one goes last.
    files.sort((a, b) => (a.name === 'widget.json') - (b.name === 'widget.json'));
    for (const f of files) {
      // It may be one they changed: keep it beside the new one.
      const old = await fileAt(state.root, f.path);
      if (old && await sha256(await old.arrayBuffer()) !== f.sha256)
        await writeFile(state.root, [...f.path.slice(0, -1), f.name + '.old'], await old.arrayBuffer());
      await writeFile(state.root, f.path, f.data);
    }
  }
  if (remove.length) {
    step(remove.length === 1 ? 'Removing 1 widget…' : `Removing ${remove.length} widgets…`);
    for (const w of remove) {
      const dir = [...WIDGETS_DIR, w.id];
      for (const name of ['widget.json', 'widget.js', 'error.log']) await removeFile(state.root, [...dir, name]);
      // What it remembered (state.json) stays, for when it comes back.
      if (!(await dirAt(state.root, dir, false).then(async (d) => { for await (const n of d.keys()) return n; return null; })))
        await removeFile(state.root, dir);
    }
  }
}

const FIND_WIDGETS = ['Find your widgets', 'Tap the cog on Home, then Add. They\u2019re under Yours.'];

async function saveWidgets() {
  const changes = widgetChanges();
  if (!await run('Saving your widgets', (step) => writeWidgets(step, changes))) return;
  const steps = [['Eject the Kobo', 'Eject its drive in your file manager, then unplug the cable.']];
  if (changes.add.length) steps.push(FIND_WIDGETS);
  if (changes.remove.length) steps.push(['Tidy up Home', 'If a widget you removed is still in your layout, remove it there with the cog.']);
  done('Widgets saved', steps);
}

// --- actions

function progress() {
  const list = $('progress');
  list.replaceChildren();
  return (text) => {
    for (const li of list.querySelectorAll('li.run')) li.className = 'ok';
    const li = document.createElement('li');
    li.className = 'run';
    li.textContent = text;
    list.append(li);
    return li;
  };
}

function finishProgress(failed) {
  for (const li of $('progress').querySelectorAll('li.run')) li.className = failed ? 'fail' : 'ok';
}

function done(title, steps) {
  $('done-title').textContent = title;
  const list = $('done-steps');
  list.replaceChildren();
  for (const [strong, text] of steps) {
    const li = document.createElement('li');
    const s = document.createElement('strong');
    s.textContent = strong;
    const t = document.createElement('span');
    t.textContent = text;
    li.append(s, t);
    list.append(li);
  }
  show('done');
}

const RESTART = [
  ['Eject the Kobo', 'Eject its drive in your file manager, then unplug the cable.'],
  ['Restart it', 'Hold the power button, choose Power off, then turn it back on.'],
];

// Runs work() on the working step; shows what failed, and a way back.
async function run(title, work) {
  $('working-title').textContent = title;
  setError('working-error', '');
  $('working-back').hidden = true;
  show('working');
  const step = progress();
  try {
    await work(step);
    finishProgress(false);
    return true;
  } catch (e) {
    finishProgress(true);
    console.error(e);
    setError('working-error', explain(e));
    $('working-back').hidden = false;
    return false;
  }
}

function explain(e) {
  if (e && e.name === 'NotAllowedError')
    return "The browser wasn't allowed to change the Kobo's drive. Go back, choose the drive again and allow changes.";
  if (e && e.name === 'NotFoundError')
    return 'The Kobo seems to have been disconnected. Connect it again and choose its drive.';
  if (e && e.name === 'QuotaExceededError')
    return "The Kobo's drive is full. Make some room on it and try again.";
  return (e && e.message) || 'Something went wrong while writing to the Kobo.';
}

async function install() {
  const k = state.kobo;
  const m = state.manifest;
  const pkg = k.package;
  const root = state.root;
  const update = !!k.installedVersion;
  const start = document.querySelector('input[name="start"]:checked')?.value || 'custom';
  const { pictures, wallpaper } = state;
  const widgets = state.packs ? widgetChanges() : { add: [], remove: [] };

  const ok = await run(update ? 'Updating' : 'Installing', async (step) => {
    step(`Downloading NickelGrid ${m.version}…`);
    const res = await fetch('files/' + encodeURIComponent(pkg.file), { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Couldn't download the mod (error ${res.status}). Reload the page and try again.`);
    const payload = await res.arrayBuffer();
    if (payload.byteLength !== pkg.size || await sha256(payload) !== pkg.sha256)
      throw new Error("The download didn't arrive intact. Reload the page and try again.");

    // Settings first: if the package write fails, nothing installs.
    if (!k.hasConfig || wallpaper) {
      step('Writing your settings…');
      let config = (await readText(root, [...MOD_DIR, 'config'])) || '';
      if (!k.hasConfig && start === 'custom') config = iniSet(config, 'layout', 'style', 'custom');
      if (wallpaper) {
        const names = await writePictures(root, pictures, step);
        config = iniSet(config, 'wallpaper', 'file', names.get(wallpaper));
      }
      if (config.trim()) await writeFile(root, [...MOD_DIR, 'config'], config.endsWith('\n') ? config : config + '\n');
    }
    if (k.removing) await removeFile(root, [...MOD_DIR, 'uninstall-now']);

    await writeWidgets(step, widgets);

    step(`Copying the mod to .kobo/${pkg.file}…`);
    await writeFile(root, ['.kobo', pkg.file], payload);
    await writeFile(root, [...MOD_DIR, 'installed-version'], m.version + '\n');
  });
  if (!ok) return;

  const steps = [
    ['Eject the Kobo', 'Eject its drive in your file manager, then unplug the cable.'],
    ['Let it restart', 'The Kobo installs the mod by itself and restarts. It takes about a minute.'],
  ];
  if (k.disabled || k.safeMode)
    steps.push(['Turn it back on', 'NickelGrid is still turned off. Connect the Kobo here again and choose Turn on when you\u2019re ready.']);
  else if (update)
    steps.push(['That\u2019s it', 'Your layout and settings are just as you left them.']);
  else
    steps.push(['Tap the cog on Home', 'It\u2019s in the status bar. From there you can add widgets, style them, and pick a wallpaper and colours.']);
  if (widgets.add.length) steps.push(FIND_WIDGETS);
  done(update ? 'Updated' : 'Almost there', steps);
}

async function toggle() {
  const k = state.kobo;
  const off = k.disabled || !!k.safeMode;
  const ok = await run(off ? 'Turning it on' : 'Turning it off', async (step) => {
    if (off) {
      step('Clearing the off switch…');
      await removeFile(state.root, [...MOD_DIR, 'disable']);
      await removeFile(state.root, [...MOD_DIR, 'safe-mode']);
      await removeFile(state.root, [...MOD_DIR, '.safe-mode-build']);
      await removeFile(state.root, [...MOD_DIR, '.starts']);
    } else {
      step('Setting the off switch…');
      await writeFile(state.root, [...MOD_DIR, 'disable'], '');
    }
  });
  if (!ok) return;
  done(off ? 'Turned on' : 'Turned off', [
    ...RESTART,
    off ? ['Your Home is back', 'With your layout and settings, just as you left them.']
        : ['Kobo\u2019s own Home is back', 'To turn NickelGrid on again, connect the Kobo here and choose Turn on.'],
  ]);
}

async function remove() {
  const wipe = $('remove-settings').checked;
  const ok = await run('Removing', async (step) => {
    // Our own package still waiting would install the mod again.
    if (state.kobo.pending === 'ours') {
      step('Removing the package that was waiting…');
      await removeFile(state.root, ['.kobo', state.kobo.package.file]);
    }
    step('Marking NickelGrid for removal…');
    await writeFile(state.root, [...MOD_DIR, 'uninstall-now'], '');
    if (wipe) {
      step('Deleting your layout, settings and pictures…');
      await clearDir(await dirAt(state.root, MOD_DIR, false), ['uninstall-now']);
    }
  });
  if (!ok) return;
  done('Removed at the next restart', [
    ...RESTART,
    ['Kobo\u2019s own Home is back', wipe ? 'The mod and its settings are gone.'
      : 'Your layout and settings stay in .adds/nickelgrid, in case you install it again.'],
  ]);
}

// --- connecting

async function choose() {
  setError('connect-error', '');
  let root;
  try {
    root = await window.showDirectoryPicker({ id: 'kobo', mode: 'readwrite' });
  } catch (e) {
    if (e.name === 'AbortError') return; // closed the picker
    setError('connect-error', e.name === 'SecurityError'
      ? "The browser won't share that drive. On Linux, Chrome can refuse drives under /run/media: try mounting the Kobo elsewhere, or install by hand."
      : "Couldn't open that drive: " + e.message);
    return;
  }
  if (root.requestPermission && await root.requestPermission({ mode: 'readwrite' }) !== 'granted') {
    setError('connect-error', "The browser wasn't allowed to change the Kobo's drive. Choose it again and allow changes.");
    return;
  }
  const k = await inspect(root).catch((e) => ({ error: 'read', message: e.message }));
  if (k.error === 'notkobo') {
    setError('connect-error', "That doesn't look like a Kobo: there's no .kobo/version on it. Choose the Kobo's drive itself (KOBOeReader), not a folder on it.");
    return;
  }
  if (k.error) {
    setError('connect-error', "Couldn't read the Kobo's drive: " + k.message);
    return;
  }
  state.root = root;
  state.kobo = k;
  renderDevice();
  // Sent here from the Widgets page, with nothing else to do first.
  if (state.adding && canAddWidgets() && !k.pending && state.manifest && atLeast(k.installedVersion, state.manifest.version)) openWidgets(false);
  else show('device');
}

async function refresh() {
  if (!state.root) return show('connect');
  try {
    state.kobo = await inspect(state.root);
    if (state.kobo.error) return show('connect');
    renderDevice();
    show('device');
  } catch {
    show('connect');
  }
}

// --- start

async function loadManifest() {
  try {
    const res = await fetch('files/manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    const m = await res.json();
    state.manifest = m;
    $('latest').textContent = `Version ${m.version}, for Kobo software 4.23 and later. It installs in about a minute.`;
    for (const p of m.packages) {
      const size = document.querySelector(`[data-size="${p.file}"]`);
      if (size) size.textContent = `(${Math.round(p.size / 1024)} KB)`;
    }
    const packs = await fetch('files/widgets/packs.json', { cache: 'no-cache' }).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (packs && atLeast(m.version, packs.needs)) state.packs = packs;
    $('stepper').querySelector('[data-step="widgets"]').hidden = !state.packs;
  } catch {
    $('latest').textContent = "Couldn't load the mod's files. Reload the page to try again.";
  }
}

function wire() {
  $('ready').addEventListener('click', () => show('connect'));
  $('choose').addEventListener('click', choose);
  $('other-kobo').addEventListener('click', () => { state.root = null; show('connect'); });
  $('install').addEventListener('click', () => state.packs ? openWidgets(true) : install());
  $('widgets-open').addEventListener('click', () => openWidgets(false));
  $('widgets-go').addEventListener('click', () => state.withInstall ? install() : saveWidgets());
  $('widgets-back').addEventListener('click', () => show('device'));
  $('widget-packs').addEventListener('change', renderWidgets);
  $('toggle').addEventListener('click', toggle);
  $('remove-start').addEventListener('click', () => { $('remove-confirm').hidden = false; });
  $('remove-cancel').addEventListener('click', () => { $('remove-confirm').hidden = true; });
  $('remove').addEventListener('click', remove);
  $('back').addEventListener('click', refresh);

  $('wallpaper-file').addEventListener('change', (e) => {
    addPictures([...e.target.files]);
    e.target.value = ''; // so the same picture can be chosen again after removing it
  });
  // Dropping pictures on the picker works like choosing them.
  const pick = $('wallpaper-pick');
  pick.addEventListener('dragover', (e) => { e.preventDefault(); pick.classList.add('over'); });
  pick.addEventListener('dragleave', () => pick.classList.remove('over'));
  pick.addEventListener('drop', (e) => {
    e.preventDefault(); pick.classList.remove('over');
    addPictures([...e.dataTransfer.files]);
  });
}

wire();
loadManifest();
show(('showDirectoryPicker' in window) && window.isSecureContext ? 'ready' : 'manual');
