'use strict';

/* =====================================================================
   ENUM – wydajny silnik edytora
   - wirtualizacja: do DOM trafiają tylko widoczne linie (+ bufor)
   - jedna pętla rAF łączy wszystkie aktualizacje (input/scroll/zaznaczenie)
   - indeks linii liczony tylko po zmianie tekstu, wyszukiwanie binarne
   - historia undo/redo zapisywana z opóźnieniem (bez kopii całego pliku
     przy każdym znaku)
   ===================================================================== */

const LINE_H = 22;          // musi zgadzać się z line-height w CSS
const PAD = 10;             // padding edytora
const OVERSCAN = 30;        // ile linii renderować ponad/pod widokiem
const EDGE_MARGIN = 10;     // przy ilu liniach od krawędzi odświeżyć okno
const MAX_HISTORY = 120;
const HISTORY_DELAY = 500;
const TAB_TYPES = ['css', 'html', 'js'];
const CURSOR_COLORS = ['#ed4a4a', '#f2da1f', '#2c73d1', '#60cc3f'];

const $ = (id) => document.getElementById(id);

/* ---------- stan ---------- */
let editor, highlighter, hlContent, lineNums, lnInner, marker, wrapper, animEl;
let currentTab = 'html';
const projectFiles = [
    { name: 'index.html', type: 'html', content: '', history: [''], redo: [] },
    { name: 'style.css', type: 'css', content: '', history: [''], redo: [] },
    { name: 'script.js', type: 'js', content: '', history: [''], redo: [] }
];

const ghostTemplates = {
    html: `<!DOCTYPE html>\n<html>\n<head>\n    <style>\n       body { \n          background: #f2eeed; \n          color: #333; \n          display: flex; \n          justify-content: center; \n          align-items: center; \n          height: 100vh; \n          margin: 0; }\n    </style>\n</head>\n<body>\n    <script>\n    <\/script>\n</body>\n</html>`,
    css: `body { \n          background: #f2eeed; \n          color: #333; \n          display: flex; \n          justify-content: center; \n          align-items: center; \n          height: 100vh; \n          margin: 0; }`
};

let currentFile = projectFiles[0];
const cur = () => currentFile;
const syncContent = () => { const f = cur(); if (f && editor) f.content = editor.value; };

/* ---------- indeks tekstu ---------- */
let src = '';
let lineStarts = [0];
let blocks = [];            // wieloliniowe komentarze [start, end)
let dirty = true;           // tekst zmieniony – trzeba przebudować indeks
let contentDirty = true;    // trzeba przerysować okno
let selS = 0, selE = 0;     // zaznaczenie (do podświetlenia)

function buildIndex(t) {
    const ls = [0];
    let i = -1;
    while ((i = t.indexOf('\n', i + 1)) !== -1) ls.push(i + 1);
    lineStarts = ls;

    const r = [];
    const re = /<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g;
    let m;
    while ((m = re.exec(t))) {
        if (m[0].indexOf('\n') !== -1) r.push([m.index, m.index + m[0].length]);
    }
    blocks = r;
}

function ensureIndex() {
    if (!dirty) return;
    dirty = false;
    src = editor.value;
    buildIndex(src);
    contentDirty = true;
}

function lineOf(pos) {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
}

function lineEnd(i) {
    return i + 1 < lineStarts.length ? lineStarts[i + 1] - 1 : src.length;
}

/* ---------- podświetlanie składni ---------- */
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const esc = (s) => s.replace(/[&<>]/g, (c) => ESC_MAP[c]);

const TOKEN_RE = /(&lt;!--.*?--&gt;|\/\*.*?\*\/|\/\/.*)|(["'].*?["'])|(#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])|rgba?\([^)]+\)|hsla?\([^)]+\))|(&lt;\/?[a-zA-Z0-9\-:]+|&gt;)|\b(function|const|let|var|return|if|else|for|while|switch|case|style|script)\b|([.!#{}])/gi;
const COLOR_RE = /(#[0-9a-fA-F]{3,8}(?![0-9a-fA-F])|rgba?\([^)]+\)|hsla?\([^)]+\))/gi;

function tinyHighlight(text) {
    if (!text) return '';
    return esc(text).replace(TOKEN_RE, (match, comment, string, color, tag, keyword, punct) => {
        if (comment) return '<span class="token comment">' + match + '</span>';
        if (string) {
            const inner = match.replace(COLOR_RE, (c) => `<span class="color-preview" style="background: ${c};"></span>${c}`);
            return '<span class="token string">' + inner + '</span>';
        }
        if (color) return `<span class="color-preview" style="background: ${match};"></span><span class="token string">${match}</span>`;
        if (tag) return '<span class="token tag">' + match + '</span>';
        if (keyword) return '<span class="token keyword">' + match + '</span>';
        if (punct) {
            if (match === '.') {
                if (currentTab === 'js') return match;
            } else if (match === '#') {
                if (currentTab === 'js') return match;
                if (currentTab === 'css') return '<span class="token tag">' + match + '</span>';
                return '<span class="token punctuation">' + match + '</span>';
            }
            return '<span class="token punctuation">' + match + '</span>';
        }
        return match;
    });
}

function firstBlockEndingAfter(a) {
    let lo = 0, hi = blocks.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (blocks[mid][1] > a) hi = mid; else lo = mid + 1;
    }
    return lo;
}

// podświetla fragment [a, b) tekstu z uwzględnieniem komentarzy blokowych
function hlRange(a, b) {
    if (a >= b) return '';
    let out = '', pos = a;
    for (let i = firstBlockEndingAfter(a); i < blocks.length && blocks[i][0] < b; i++) {
        const cs = Math.max(blocks[i][0], a), ce = Math.min(blocks[i][1], b);
        if (cs > pos) out += tinyHighlight(src.slice(pos, cs));
        out += '<span class="token comment">' + esc(src.slice(cs, ce)) + '</span>';
        pos = ce;
    }
    if (pos < b) out += tinyHighlight(src.slice(pos, b));
    return out;
}

function buildHtml(a, b) {
    const s = Math.max(selS, a), e = Math.min(selE, b);
    if (selE > selS && s < e) {
        return hlRange(a, s) +
            '<span class="virtual-selection" style="position:static;z-index:auto">' + hlRange(s, e) + '</span>' +
            hlRange(e, b);
    }
    return hlRange(a, b);
}

/* ---------- pętla renderująca (1x na klatkę) ---------- */
let raf = 0;
let rStart = -1, rEnd = -1;
let lnStart = -1, lnEnd = -1, lnDigits = 0;
let lastTransform = '', lastScrollTop = -1;
let markerShown = true;

function schedule() { if (!raf) raf = requestAnimationFrame(frame); }

function frame() {
    raf = 0;
    if (!editor) return;
    ensureIndex();

    const total = lineStarts.length;
    const st = editor.scrollTop, sl = editor.scrollLeft;
    const vh = editor.clientHeight || 600;
    const first = Math.max(0, Math.floor((st - PAD) / LINE_H));
    const last = Math.min(total - 1, Math.ceil((st + vh - PAD) / LINE_H));

    const needWindow = contentDirty || rStart < 0 || first < rStart || last >= rEnd ||
        (rStart > 0 && first < rStart + EDGE_MARGIN) ||
        (rEnd < total && last >= rEnd - EDGE_MARGIN);

    if (needWindow) {
        const s = Math.max(0, first - OVERSCAN);
        const e = Math.min(total, last + OVERSCAN + 1);
        const a = lineStarts[s];
        const b = e < total ? lineStarts[e] - 1 : src.length;
        hlContent.innerHTML = buildHtml(a, b);
        rStart = s; rEnd = e;
        contentDirty = false;

        if (s !== lnStart || e !== lnEnd) {
            let nums = '';
            for (let i = s; i < e; i++) nums += (i + 1) + (i < e - 1 ? '\n' : '');
            lnInner.textContent = nums;
            lnStart = s; lnEnd = e;
        }
        const digits = String(total).length;
        if (digits !== lnDigits) {
            lnDigits = digits;
            lineNums.style.width = Math.max(30, digits * 10) + 'px';
        }
    }

    const ty = rStart * LINE_H - st;
    const tf = `translate3d(${-sl}px,${ty}px,0)`;
    if (tf !== lastTransform) {
        hlContent.style.transform = tf;
        lnInner.style.transform = `translate3d(0,${ty}px,0)`;
        lastTransform = tf;
    }

    updateMarker(st);
    lastScrollTop = st;
}

function updateMarker(st) {
    const idx = lineOf(editor.selectionStart);
    const y = idx * LINE_H + PAD - st + 8;
    const ch = wrapper.parentElement.offsetHeight;
    const visible = !(y < 0 || y > ch - 10);
    if (visible !== markerShown) { marker.style.opacity = visible ? '1' : '0'; markerShown = visible; }
    if (visible) {
        marker.style.transition = st !== lastScrollTop ? 'none' : '';
        marker.style.transform = `translate3d(0,${y}px,0)`;
    }
}

/* globalne atrapy dla inline oninput="updateText(...); updateLines();" w HTML */
function updateText() { dirty = true; schedule(); }
function updateLines() { schedule(); }

function setValue(v) {
    const st = editor.scrollTop;
    editor.value = v;
    editor.scrollTop = st;
    dirty = true;
    schedule();
    queueSave();
}

/* ---------- historia (undo/redo) ---------- */
let histTimer = 0;

function queueHistory() {
    clearTimeout(histTimer);
    histTimer = setTimeout(commitHistory, HISTORY_DELAY);
}

function commitHistory() {
    clearTimeout(histTimer);
    histTimer = 0;
    const f = cur();
    if (!f || !editor) return;
    const v = editor.value;
    if (f.history[f.history.length - 1] === v) return;
    f.history.push(v);
    f.redo.length = 0;
    const limit = v.length > 200000 ? 30 : MAX_HISTORY;
    while (f.history.length > limit) f.history.shift();
}

function undo() {
    commitHistory();
    const f = cur();
    if (!f || f.history.length < 2) return;
    f.redo.push(f.history.pop());
    setValue(f.history[f.history.length - 1]);
}

function redo() {
    commitHistory();
    const f = cur();
    if (!f || !f.redo.length) return;
    const v = f.redo.pop();
    f.history.push(v);
    setValue(v);
}

let holdTimer = 0, holdInterval = 0, holdFired = false;
function startContinuousAction(fn) {
    stopContinuousAction();
    holdFired = false;
    holdTimer = setTimeout(() => {
        holdInterval = setInterval(() => { holdFired = true; fn(); }, 60);
    }, 400);
}
function stopContinuousAction() {
    clearTimeout(holdTimer);
    clearInterval(holdInterval);
    holdTimer = holdInterval = 0;
}

/* ---------- pliki, foldery, zakładki ---------- */
const STORAGE_KEY = 'enum.project.v1';
const collapsed = new Set();       // zwinięte foldery (ścieżki)
const lastByType = {};             // ostatnio otwarty plik danego typu
let selectedFolder = '';           // folder, w którym tworzymy nowe elementy
let renameTarget = null;           // element w trybie zmiany nazwy

const isFolder = (f) => f.type === 'folder';
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

function typeFromName(name) {
    const ext = name.split('.').pop().toLowerCase();
    if (ext === 'htm' || ext === 'html') return 'html';
    if (ext === 'mjs' || ext === 'js') return 'js';
    if (ext === 'css') return 'css';
    return 'text';
}

function newFile(name, content) {
    return { name, type: typeFromName(name), content, history: [content], redo: [] };
}

// czyści ścieżkę: "a\\b//c.js" -> "a/b/c.js"; null = niepoprawna
function cleanName(raw) {
    const parts = String(raw).trim().replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    for (const p of parts) {
        if (p === '.' || p === '..' || /[<>:"|?*\u0000-\u001f]/.test(p)) return null;
    }
    return parts.join('/');
}

const nameTaken = (name, except) =>
    projectFiles.some((f) => f !== except && f.name.toLowerCase() === name.toLowerCase());

// tworzy brakujące foldery nadrzędne; false gdy na drodze stoi plik
function ensureFolders(path) {
    const parts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
        const p = parts.slice(0, i).join('/');
        const hit = projectFiles.find((f) => f.name.toLowerCase() === p.toLowerCase());
        if (hit && !isFolder(hit)) return false;
        if (!hit) projectFiles.push({ name: p, type: 'folder' });
    }
    return true;
}

function markTabs() {
    document.querySelectorAll('.tabs .tab').forEach((t) => {
        const on = t.getAttribute('data-tab') === currentTab;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', on);
        t.setAttribute('aria-hidden', !on);
    });
}

function playTabAnim() {
    animEl.classList.remove('animate-tab');
    void animEl.offsetWidth;
    animEl.classList.add('animate-tab');
    wrapper.classList.add('content-blur');
    setTimeout(() => wrapper.classList.remove('content-blur'), 120);
}

function openFile(f) {
    if (!f || isFolder(f) || f === currentFile) return;
    if (currentFile) { commitHistory(); syncContent(); }
    currentFile = f;
    currentTab = f.type;
    lastByType[f.type] = f;
    selectedFolder = dirName(f.name);
    markTabs();
    playTabAnim();

    editor.value = f.content;
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
    editor.setSelectionRange(0, 0);
    selS = selE = 0;
    dirty = true;
    schedule();
    renderFileList();
    queueSave();
}

function switchTab(tab) {
    if (currentTab === tab) return;
    const last = lastByType[tab];
    openFile(projectFiles.includes(last) ? last : projectFiles.find((f) => f.type === tab));
}

function loadFile(f) {
    openFile(f);
    $('file-explorer').classList.remove('show');
}

function bars() {
    const showing = $('file-explorer').classList.toggle('show');
    if (showing) document.querySelector('.menu').classList.remove('show');
}

function getFileIcon(fileName) {
    const ext = fileName.split('.').pop().toLowerCase();
    const icons = {
        'py': 'fa-brands fa-python', 'cpp': 'fa-solid fa-c', 'c': 'fa-solid fa-c',
        'cs': 'fa-solid fa-hashtag', 'java': 'fa-brands fa-java', 'json': 'fa-brands fa-node-js',
        'js': 'fa-brands fa-js', 'mjs': 'fa-brands fa-js', 'ts': 'fa-brands fa-typescript', 'go': 'fa-solid fa-g',
        'sql': 'fa-solid fa-database', 'php': 'fa-brands fa-php', 'rs': 'fa-solid fa-gear',
        'r': 'fa-solid fa-chart-line', 'rb': 'fa-solid fa-gem', 'swift': 'fa-brands fa-swift',
        'kt': 'fa-solid fa-k', 'html': 'fa-brands fa-html5', 'htm': 'fa-brands fa-html5',
        'css': 'fa-brands fa-css3-alt', 'bin': 'fa-solid fa-square-binary', 'dat': 'fa-solid fa-database',
        'lua': 'fa-regular fa-circle-dot', 'bas': 'fa-brands fa-bimobject',
        'vb': 'fa-solid fa-v', 'vbs': 'fa-solid fa-v', 'vba': 'fa-solid fa-v',
        'pascal': 'fa-brands fa-pandora', 'rkt': 'fa-solid fa-y',
        'tcl': 'fa-solid fa-feather', 'expect': 'fa-solid fa-feather',
        'cr': 'fa-solid fa-hexagon', 'nim': 'fa-brands fa-square-web-awesome',
        'nims': 'fa-brands fa-square-web-awesome', 'pl': 'fa-solid fa-horse-head',
        'hx': 'fa-solid fa-xmark', 'ex': 'fa-solid fa-ring', 'f': 'fa-solid fa-florin-sign',
        'rex': 'fa-brands fa-ravelry', 'rexx': 'fa-brands fa-ravelry',
        'md': 'fa-solid fa-file-lines', 'txt': 'fa-solid fa-file-lines', 'svg': 'fa-solid fa-image'
    };
    return icons[ext] || 'fa-solid fa-circle';
}

// foldery przed plikami, na każdym poziomie drzewa alfabetycznie
function sortedEntries() {
    return projectFiles.slice().sort((a, b) => {
        const pa = a.name.split('/'), pb = b.name.split('/');
        const n = Math.min(pa.length, pb.length);
        for (let i = 0; i < n; i++) {
            if (pa[i] === pb[i]) continue;
            const fa = i < pa.length - 1 || isFolder(a);
            const fb = i < pb.length - 1 || isFolder(b);
            if (fa !== fb) return fa ? -1 : 1;
            return pa[i].localeCompare(pb[i], undefined, { numeric: true });
        }
        return pa.length - pb.length;
    });
}

function renderFileList() {
    const container = $('file-list-container');
    container.textContent = '';
    const frag = document.createDocumentFragment();

    sortedEntries().forEach((entry) => {
        const parts = entry.name.split('/');
        for (let i = 1; i < parts.length; i++) {
            if (collapsed.has(parts.slice(0, i).join('/'))) return;   // rodzic zwinięty
        }
        const folder = isFolder(entry);

        const item = document.createElement('div');
        item.className = 'file-item';
        item.style.paddingLeft = (12 + (parts.length - 1) * 12) + 'px';
        if (entry === currentFile) item.style.borderColor = 'var(--accent)';

        const label = document.createElement('span');
        label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;';
        const icon = document.createElement('i');
        icon.className = folder
            ? (collapsed.has(entry.name) ? 'fa-solid fa-folder' : 'fa-solid fa-folder-open')
            : getFileIcon(entry.name);
        icon.style.cssText = 'margin-right:8px;color:var(--accent);';
        label.append(icon, baseName(entry.name));

        const actions = document.createElement('span');
        actions.style.cssText = 'display:flex;gap:10px;flex-shrink:0;margin-left:6px;';
        const ren = document.createElement('i');
        ren.className = 'fa-solid fa-pen';
        ren.style.color = '#888';
        ren.addEventListener('click', (e) => { e.stopPropagation(); openRename(entry); });
        const del = document.createElement('i');
        del.className = 'fa-solid fa-trash-can';
        del.style.color = '#ed4a4a';
        del.addEventListener('click', (e) => { e.stopPropagation(); deleteEntry(entry); });
        actions.append(ren, del);

        item.append(label, actions);
        item.addEventListener('click', () => {
            if (folder) {
                selectedFolder = entry.name;
                if (collapsed.has(entry.name)) collapsed.delete(entry.name); else collapsed.add(entry.name);
                renderFileList();
            } else {
                loadFile(entry);
            }
        });
        frag.appendChild(item);
    });
    container.appendChild(frag);
}

function deleteEntry(entry) {
    const doomed = isFolder(entry)
        ? projectFiles.filter((f) => f === entry || f.name.startsWith(entry.name + '/'))
        : [entry];
    if (!projectFiles.some((f) => !isFolder(f) && !doomed.includes(f))) {
        alert('At least one file must remain in the project.');
        return;
    }
    const what = isFolder(entry) ? `folder "${entry.name}" with ${doomed.length - 1} item(s)` : `"${entry.name}"`;
    if (!confirm(`Delete ${what}?`)) return;

    const wasCurrent = doomed.includes(currentFile);
    if (wasCurrent) { commitHistory(); currentFile = null; }
    doomed.forEach((d) => projectFiles.splice(projectFiles.indexOf(d), 1));
    if (selectedFolder && !projectFiles.some((f) => f.name === selectedFolder)) selectedFolder = '';

    if (wasCurrent) {
        const last = lastByType[currentTab];
        openFile(projectFiles.includes(last) ? last : projectFiles.find((f) => !isFolder(f)));
    }
    renderFileList();
    queueSave();
}

/* --- modal tworzenia / zmiany nazwy (używa istniejącego HTML) --- */
function openCreateMenu() {
    renameTarget = null;
    $('modal-create-title').textContent = 'File/Folder Creation';
    $('new-item-type').style.display = '';
    $('new-file-name').value = selectedFolder ? selectedFolder + '/' : '';
    $('create-file-modal').style.display = 'flex';
    $('new-file-name').focus();
}

function openRename(entry) {
    renameTarget = entry;
    $('modal-create-title').textContent = 'Rename';
    $('new-item-type').style.display = 'none';
    $('new-file-name').value = entry.name;
    $('create-file-modal').style.display = 'flex';
    $('new-file-name').focus();
    $('new-file-name').select();
}

function closeCreateMenu() {
    $('create-file-modal').style.display = 'none';
    $('new-item-type').style.display = '';
    $('modal-create-title').textContent = 'File/Folder Creation';
    renameTarget = null;
}

function confirmCreateItem() {
    const input = $('new-file-name');
    const name = cleanName(input.value);
    if (!name) { alert('Invalid name.'); return; }

    if (renameTarget) {
        const err = renameEntry(renameTarget, name);
        if (err) { alert(err); return; }
    } else {
        if (nameTaken(name)) { alert('This name already exists.'); return; }
        if (!ensureFolders(name)) { alert('A file is in the way of that path.'); return; }
        if ($('new-item-type').value === 'folder') {
            projectFiles.push({ name, type: 'folder' });
        } else {
            const f = newFile(name, '');
            projectFiles.push(f);
            closeCreateMenu();
            input.value = '';
            openFile(f);
            renderFileList();
            queueSave();
            return;
        }
    }
    closeCreateMenu();
    input.value = '';
    renderFileList();
    queueSave();
}

function renameEntry(entry, name) {
    if (name === entry.name) return null;
    if (nameTaken(name, entry)) return 'This name already exists.';

    if (isFolder(entry)) {
        const old = entry.name;
        if (name.startsWith(old + '/')) return 'Cannot move a folder into itself.';
        if (!ensureFolders(name)) return 'A file is in the way of that path.';
        projectFiles.forEach((f) => {
            if (f === entry) f.name = name;
            else if (f.name.startsWith(old + '/')) f.name = name + f.name.slice(old.length);
        });
        collapsed.clear();
        selectedFolder = '';
    } else {
        if (!ensureFolders(name)) return 'A file is in the way of that path.';
        entry.name = name;
        const t = typeFromName(name);
        if (t !== entry.type) {
            if (lastByType[entry.type] === entry) delete lastByType[entry.type];
            entry.type = t;
            lastByType[t] = entry;
            if (entry === currentFile) {
                currentTab = t;
                markTabs();
                contentDirty = true;     // inna składnia
                schedule();
            }
        }
    }
    return null;
}

/* --- zapis / odczyt projektu (localStorage) --- */
let saveTimer = 0;
function queueSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 800);
}

function save() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (!editor) return false;
    syncContent();
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
            v: 1,
            files: projectFiles.map((f) => (isFolder(f)
                ? { name: f.name, type: 'folder' }
                : { name: f.name, content: f.content || '' })),
            current: currentFile ? currentFile.name : null,
            collapsed: [...collapsed]
        }));
        return true;
    } catch (err) {
        console.warn('Enum: could not save project', err);
        return false;
    }
}

function loadProject() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const d = JSON.parse(raw);
        if (!d || !Array.isArray(d.files)) return;
        const files = [];
        d.files.forEach((f) => {
            const name = f && typeof f.name === 'string' ? cleanName(f.name) : null;
            if (!name || files.some((x) => x.name === name)) return;
            files.push(f.type === 'folder' ? { name, type: 'folder' } : newFile(name, String(f.content || '')));
        });
        const first = files.find((f) => !isFolder(f));
        if (!first) return;
        projectFiles.splice(0, projectFiles.length, ...files);
        currentFile = files.find((f) => f.name === d.current && !isFolder(f)) || first;
        (d.collapsed || []).forEach((c) => collapsed.add(c));
    } catch (err) {
        console.warn('Enum: could not load project', err);
    }
}

/* ---------- kasowanie / wklejanie ---------- */
function trash() { $('confirm-modal').style.display = 'flex'; }
function hideTrash() { $('confirm-modal').style.display = 'none'; }
function confirmTrash() {
    const wave = $('delete-wave');
    hideTrash();
    wave.classList.remove('animate-delete');
    void wave.offsetWidth;
    wave.classList.add('animate-delete');
    setTimeout(() => {
        setValue('');
        commitHistory();
    }, 150);
}

async function paste() {
    try {
        const text = await navigator.clipboard.readText();
        setValue(text);
        commitHistory();
    } catch (err) {
        console.error('Clipboard access denied or error:', err);
        alert("Couldn't paste text. Make sure you've given permission to access your clipboard.");
    }
}

/* ---------- wstawianie tekstu z zachowaniem natywnego undo ---------- */
function insertAtCaret(str) {
    if (!document.execCommand('insertText', false, str)) {
        const s = editor.selectionStart, e = editor.selectionEnd;
        editor.setRangeText(str, s, e, 'end');
        editor.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function goToLine(i) {
    ensureIndex();
    i = Math.max(0, Math.min(lineStarts.length - 1, i));
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(lineStarts[i], lineStarts[i]);
    editor.scrollTop = Math.max(0, i * LINE_H - editor.clientHeight / 3);
    schedule();
}

/* ---------- podgląd (rozwiązywanie ścieżek między plikami) ---------- */
const blobUrls = [];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const MIME = {
    html: 'text/html', htm: 'text/html', css: 'text/css', js: 'application/javascript',
    mjs: 'application/javascript', json: 'application/json', svg: 'image/svg+xml',
    xml: 'application/xml', txt: 'text/plain', md: 'text/plain'
};
const mimeOf = (name) => MIME[name.split('.').pop().toLowerCase()] || 'text/plain';

const CONSOLE_HOOK = '<script>(function(){var p=function(t,m,l){parent.postMessage({__enum:1,t:t,m:m,l:l},"*")};' +
    'window.addEventListener("error",function(e){p("error",e.message,(e.filename||"").indexOf("blob:")===0?0:e.lineno)});' +
    'window.addEventListener("unhandledrejection",function(e){p("error",String(e.reason))});})()<\/script>';

const isExternalRef = (r) => /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(r);

// "../css/a.css" względem "pages/x.html" -> "css/a.css"
function resolvePath(base, ref) {
    ref = ref.trim();
    if (!ref || isExternalRef(ref)) return null;
    ref = ref.split('#')[0].split('?')[0];
    if (!ref) return null;
    try { ref = decodeURIComponent(ref); } catch (e) { /* zostaw */ }
    const parts = ref.charAt(0) === '/' ? [] : dirName(base).split('/').filter(Boolean);
    for (const seg of ref.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.join('/');
}

function lookupFile(path) {
    if (path == null) return null;
    const low = path.toLowerCase();
    return projectFiles.find((f) => !isFolder(f) && f.name === path) ||
        projectFiles.find((f) => !isFolder(f) && f.name.toLowerCase() === low) || null;
}

function buildPreview(entry) {
    const cache = new Map();
    const stack = new Set([entry]);      // ochrona przed cyklami

    const rewrite = (ref, base) => {
        const f = lookupFile(resolvePath(base, ref));
        return f ? urlFor(f) : null;
    };

    const processCss = (css, base) => css
        .replace(/@import\s+(?:url\(\s*)?(["'])(.*?)\1\s*\)?/gi, (m, q, ref) => {
            const u = rewrite(ref, base);
            return u ? `@import ${q}${u}${q}` : m;
        })
        .replace(/url\(\s*(["']?)([^"')]*?)\1\s*\)/gi, (m, q, ref) => {
            const u = rewrite(ref, base);
            return u ? `url(${q}${u}${q})` : m;
        });

    const processJs = (js, base) => js.replace(
        /(\bfrom\s*|\bimport\s*\(?\s*|\bfetch\s*\(\s*|\bnew\s+Worker\s*\(\s*|\bimportScripts\s*\(\s*)(["'])([^"'\n]+)\2/g,
        (m, pre, q, ref) => {
            const u = rewrite(ref, base);
            return u ? `${pre}${q}${u}${q}` : m;
        });

    const processHtml = (html, base) => {
        html = html
            .replace(/(<style[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, c) => a + processCss(css, base) + c)
            .replace(/(<script(?![^>]*\bsrc\s*=)[^>]*>)([\s\S]*?)(<\/script>)/gi, (m, a, js, c) => a + processJs(js, base) + c)
            .replace(/\b(src|href|poster|data-src|action)\s*=\s*(["'])(.*?)\2/gi, (m, attr, q, ref) => {
                const u = rewrite(ref, base);
                return u ? `${attr}=${q}${u}${q}` : m;
            });
        return /<head[^>]*>/i.test(html)
            ? html.replace(/<head[^>]*>/i, (m) => m + CONSOLE_HOOK)
            : CONSOLE_HOOK + html;
    };

    function urlFor(file) {
        if (cache.has(file)) return cache.get(file);
        if (stack.has(file)) return null;        // cykl – zostaw oryginalny link
        stack.add(file);
        let body = file.content;
        if (file.type === 'html') body = processHtml(body, file.name);
        else if (file.type === 'css') body = processCss(body, file.name);
        else if (file.type === 'js') body = processJs(body, file.name);
        stack.delete(file);
        const url = URL.createObjectURL(new Blob([body], { type: mimeOf(file.name) }));
        blobUrls.push(url);
        cache.set(file, url);
        return url;
    }

    return processHtml(entry.content, entry.name);
}

function pickPreviewEntry() {
    if (currentFile && currentFile.type === 'html') return currentFile;
    return lookupFile('index.html') || projectFiles.find((f) => f.type === 'html') || null;
}

function runPreview() {
    syncContent();
    const container = $('preview-container');
    const frame = $('preview-frame');
    const handle = $('preview-handle');

    container.style.transform = 'translateY(0)';
    container.style.display = 'flex';
    container.style.pointerEvents = 'auto';
    frame.style.pointerEvents = 'auto';
    if (handle) handle.style.pointerEvents = 'auto';
    resetConsole();

    // ciężką pracę robimy po pokazaniu panelu – brak zacięcia przy tapnięciu
    requestAnimationFrame(() => {
        blobUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
        const entry = pickPreviewEntry();
        frame.srcdoc = entry
            ? buildPreview(entry)
            : '<body style="font-family:sans-serif;color:#999;background:#272727;display:flex;height:100vh;margin:0;align-items:center;justify-content:center">No HTML file to preview</body>';
        setTimeout(() => frame.focus(), 50);
    });
}

function closePreview() {
    const container = $('preview-container');
    container.style.display = 'none';
    container.style.transform = 'translateY(0)';
    $('preview-frame').srcdoc = '';   // zatrzymaj skrypty/animacje podglądu
}

function initDrag() {
    const container = $('preview-container');
    const handle = $('preview-handle');
    const iframe = $('preview-frame');
    if (!handle || !container) return;

    let startY = 0, dy = 0, dragging = false, dragRaf = 0;

    handle.addEventListener('pointerdown', (e) => {
        dragging = true;
        startY = e.clientY;
        dy = 0;
        handle.setPointerCapture(e.pointerId);
        container.style.transition = 'none';
        iframe.style.pointerEvents = 'none';
    });

    handle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        dy = Math.max(0, e.clientY - startY);
        if (!dragRaf) {
            dragRaf = requestAnimationFrame(() => {
                dragRaf = 0;
                container.style.transform = `translate3d(0,${dy}px,0)`;
            });
        }
    });

    const end = () => {
        if (!dragging) return;
        dragging = false;
        container.style.transition = 'transform 0.3s cubic-bezier(0.25, 1, 0.5, 1)';
        if (dy > window.innerHeight / 2) {
            closePreview();
        } else {
            container.style.transform = 'translate3d(0,0,0)';
            iframe.style.pointerEvents = 'auto';
        }
        dy = 0;
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
}

/* ---------- konsola ---------- */
function resetConsole() {
    $('console-logs').innerHTML = '<div class="log-info" data-empty="1" style="padding:10px;">No errors! Check preview</div>';
}

function toggleConsole() {
    const p = $('console-panel');
    p.style.display = p.style.display === 'flex' ? 'none' : 'flex';
}

window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || !d.__enum || e.source !== $('preview-frame').contentWindow) return;
    const box = $('console-logs');
    if (box.firstElementChild && box.firstElementChild.dataset.empty) box.textContent = '';
    const item = document.createElement('div');
    item.className = 'log-item log-error';
    if (d.l) {
        const ln = document.createElement('span');
        ln.className = 'log-line';
        ln.textContent = 'L' + d.l;
        item.appendChild(ln);
        item.addEventListener('click', () => {
            if (currentTab === 'html') { toggleConsole(); goToLine(d.l - 1); }
        });
    }
    item.append(String(d.m));
    box.appendChild(item);
});

/* ---------- eksport (pliki css/js wklejone do jednego HTML) ---------- */
function exportAndShare() {
    syncContent();
    const entry = pickPreviewEntry();
    if (!entry) { alert('No HTML file to export.'); return; }

    let html = entry.content
        .replace(/<link\b[^>]*\bhref\s*=\s*(["'])(.*?)\1[^>]*>/gi, (m, q, ref) => {
            if (!/stylesheet/i.test(m)) return m;
            const f = lookupFile(resolvePath(entry.name, ref));
            return f && f.type === 'css' ? `<style>${f.content}</style>` : m;
        })
        .replace(/<script\b([^>]*?)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gi, (m, a, q, ref, b) => {
            const f = lookupFile(resolvePath(entry.name, ref));
            return f && f.type === 'js'
                ? `<script${a}${b}>${f.content.replace(/<\/script/gi, '<\\/script')}<\/script>`
                : m;
        });

    if (!/<html[\s>]/i.test(html)) {
        html = `<!DOCTYPE html>\n<html lang="pl">\n<head>\n<meta charset="UTF-8">\n</head>\n<body>\n${html}\n</body>\n</html>`;
    }
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    window.open(url);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/* ---------- formatowanie ---------- */
function formatCode() {
    let text = editor.value;
    if (!text || !text.trim()) return;

    let sparkle = $('format-sparkle');
    if (!sparkle) {
        sparkle = document.createElement('div');
        sparkle.id = 'format-sparkle';
        sparkle.className = 'format-sparkle-overlay';
        document.body.appendChild(sparkle);
    }
    sparkle.classList.remove('animate-sparkle');
    void sparkle.offsetWidth;
    sparkle.classList.add('animate-sparkle');

    setTimeout(() => {
        const formatCSS = (cssText) => {
            const urls = [];
            const safe = cssText.replace(/url\((.*?)\)/gi, (m, u) => {
                urls.push(u);
                return `___URL_PLACEHOLDER_${urls.length - 1}___`;
            });
            return safe
                .replace(/\r?\n/g, ' ')
                .replace(/\s+/g, ' ')
                .replace(/\s*\{\s*/g, ' { ')
                .replace(/(?<=[\w\)])\s*:\s*/g, ': ')
                .replace(/:\s+:/g, '::')
                .replace(/;\s*/g, '; ')
                .replace(/\s*\}\s*/g, ' }\n')
                .replace(/___URL_PLACEHOLDER_(\d+)___/g, (m, i) => `url(${urls[i]})`)
                .replace(/;\s+}/g, '; }')
                .trim();
        };

        if (currentTab === 'css') {
            text = formatCSS(text);
        } else if (currentTab === 'html') {
            const scripts = [];
            text = text.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, (m) => {
                scripts.push(m);
                return `___SCRIPT_PLACEHOLDER_${scripts.length - 1}___`;
            });

            let indentLevel = 0;
            const tabSize = '    ';

            text = text
                .replace(/\s+/g, ' ')
                .replace(/>\s*</g, '>\n<')
                .split('\n')
                .map((line) => {
                    const t = line.trim();
                    if (!t) return null;
                    if (/^<\//.test(t)) indentLevel = Math.max(0, indentLevel - 1);
                    const out = tabSize.repeat(indentLevel) + t;
                    if (/^<[^/!][^>]*[^/]>$/.test(t) && !/<(link|meta|br|img|hr|input)/i.test(t)) indentLevel++;
                    return out.trimEnd();
                })
                .filter((l) => l)
                .join('\n')
                .replace(/(<style[\s\S]*?>)([\s\S]*?)(<\/style>)/gi, (m, open, css, close) =>
                    `${open}\n${formatCSS(css)}\n${close}`);

            scripts.forEach((tag, i) => { text = text.replace(`___SCRIPT_PLACEHOLDER_${i}___`, () => tag); });
        }

        setValue(text.trim());
        commitHistory();
    }, 300);

    setTimeout(() => editor.focus(), 600);
}

/* ---------- wyszukiwanie ---------- */
function searchCode() {
    const locate = $('locate');
    const overlay = document.querySelector('.overlay');
    const input = $('locate-input');
    if (locate.style.display !== 'flex') {
        locate.style.display = 'flex';
        overlay.style.display = 'block';
        input.value = '';
        $('search-results-list').textContent = '';
        input.focus();
    } else {
        locate.style.display = 'none';
        overlay.style.display = 'none';
    }
}

function makeSearchResult(li) {
    const div = document.createElement('div');
    div.className = 'search-line-item';
    const num = document.createElement('span');
    num.className = 'search-line-number';
    num.textContent = li + 1;
    const txt = document.createElement('span');
    txt.textContent = src.slice(lineStarts[li], lineStarts[li] + 40) + '...';
    div.append(num, ' ', txt);
    div.onmousedown = (e) => {
        e.preventDefault();
        searchCode();
        goToLine(li);
    };
    return div;
}

function runSearch() {
    const val = $('locate-input').value.toLowerCase();
    const box = $('search-results-list');
    box.textContent = '';
    if (val.length < 3) return;

    ensureIndex();
    const hay = src.toLowerCase();
    const frag = document.createDocumentFragment();
    let pos = 0, count = 0;
    while (count < 80) {
        pos = hay.indexOf(val, pos);
        if (pos === -1) break;
        const li = lineOf(pos);
        frag.appendChild(makeSearchResult(li));
        count++;
        if (li + 1 >= lineStarts.length) break;
        pos = lineStarts[li + 1];          // jeden wynik na linię
    }
    box.appendChild(frag);
}

/* ---------- inicjalizacja ---------- */
function init() {
    editor = $('editor');
    highlighter = $('highlighting');
    hlContent = $('highlighting-content');
    lineNums = $('line-numbers');
    marker = $('line-marker');
    animEl = $('tab-anim');
    wrapper = document.querySelector('.editor-wrapper');

    hlContent.style.cssText = 'display:block;will-change:transform;';
    lnInner = document.createElement('div');
    lnInner.style.willChange = 'transform';
    lineNums.textContent = '';
    lineNums.appendChild(lnInner);
    marker.style.top = '0px';
    marker.style.willChange = 'transform';

    loadProject();
    currentTab = currentFile.type;
    lastByType[currentTab] = currentFile;
    selectedFolder = dirName(currentFile.name);
    editor.value = currentFile.content;
    dirty = true;
    markTabs();
    renderFileList();

    /* edycja */
    editor.addEventListener('input', () => { dirty = true; queueHistory(); queueSave(); schedule(); });
    editor.addEventListener('scroll', schedule);
    editor.addEventListener('click', schedule);
    editor.addEventListener('keyup', schedule);
    window.addEventListener('resize', schedule);
    if ('ResizeObserver' in window) new ResizeObserver(schedule).observe(editor);

    document.addEventListener('selectionchange', () => {
        if (document.activeElement !== editor) return;
        const s = editor.selectionStart, e = editor.selectionEnd;
        if (s === selS && e === selE) return;
        const hadSel = selE > selS;
        selS = s; selE = e;
        if (e > s || hadSel) contentDirty = true;
        schedule();
    });

    editor.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
            e.preventDefault();
            insertAtCaret('    ');
        } else if (e.key === 'Enter') {
            e.preventDefault();
            const v = editor.value, pos = editor.selectionStart;
            const lineStart = v.lastIndexOf('\n', pos - 1) + 1;
            const indent = v.slice(lineStart, pos).match(/^\s*/)[0];
            insertAtCaret('\n' + indent);
        }
    });

    /* potrójne kliknięcie: szablon / zaznaczenie linii */
    editor.addEventListener('click', (e) => {
        if (e.detail !== 3) return;
        if (editor.value.trim() === '' && ghostTemplates[currentTab]) {
            setValue(ghostTemplates[currentTab]);
            commitHistory();
        } else {
            ensureIndex();
            const li = lineOf(editor.selectionStart);
            const start = lineStarts[li], end = lineEnd(li);
            const first = src.slice(start, end).search(/\S/);
            editor.setSelectionRange(first === -1 ? start : start + first, end);
        }
    });

    /* numeracja linii – tap = kursor, długie przytrzymanie = góra/dół */
    let lnTimer = 0;
    lineNums.style.pointerEvents = 'auto';
    const lnEndTouch = () => {
        clearTimeout(lnTimer);
        wrapper.classList.remove('fast-scroll-active');
        lineNums.classList.remove('scrolling');
    };
    lineNums.addEventListener('touchstart', (e) => {
        ensureIndex();
        const rect = lineNums.getBoundingClientRect();
        const y = e.touches[0].clientY - rect.top;
        const isTop = y < rect.height / 2;
        const idx = Math.max(0, Math.min(lineStarts.length - 1, Math.floor((y - PAD + editor.scrollTop) / LINE_H)));
        const pos = lineStarts[idx];

        editor.focus({ preventScroll: true });
        editor.setSelectionRange(pos, pos);

        lnTimer = setTimeout(() => {
            wrapper.classList.add('fast-scroll-active');
            lineNums.classList.add('scrolling');
            if (isTop) {
                editor.scrollTo({ top: 0, behavior: 'smooth' });
                editor.setSelectionRange(0, 0);
            } else {
                editor.scrollTo({ top: editor.scrollHeight, behavior: 'smooth' });
                editor.setSelectionRange(src.length, src.length);
            }
            setTimeout(lnEndTouch, 500);
        }, 400);

        if (e.touches.length > 1) editor.setSelectionRange(editor.selectionStart, lineEnd(idx));
    }, { passive: true });
    lineNums.addEventListener('touchend', lnEndTouch, { passive: true });
    lineNums.addEventListener('touchcancel', lnEndTouch, { passive: true });

    /* pasek narzędzi */
    const toolbarActions = {
        console: toggleConsole, paste, trash, undo, redo, bars,
        save: () => { if (typeof save === 'function') save(); },
        export: exportAndShare
    };
    const toolbar = $('main-toolbar');

    toolbar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (btn) {
            const action = btn.dataset.action;
            const wasHold = holdFired && (action === 'undo' || action === 'redo');
            holdFired = false;
            if (!wasHold && toolbarActions[action]) toolbarActions[action]();
            btn.classList.remove('tab-icon-click');
            void btn.offsetWidth;
            btn.classList.add('tab-icon-click');
            return;
        }
        const tabBtn = e.target.closest('[data-tab]');
        if (tabBtn) switchTab(tabBtn.dataset.tab);
    });

    toolbar.addEventListener('pointerdown', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        if (btn.dataset.action === 'undo') startContinuousAction(undo);
        if (btn.dataset.action === 'redo') startContinuousAction(redo);
    }, { passive: true });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => toolbar.addEventListener(ev, stopContinuousAction));

    /* zakładki: ripple + swipe */
    const tabsContainer = document.querySelector('.tabs');
    tabsContainer.addEventListener('pointerdown', (e) => {
        const tab = e.target.closest('.tab');
        if (!tab) return;
        const rect = tab.getBoundingClientRect();
        tab.style.setProperty('--mouse-x', (e.clientX - rect.left) + 'px');
        tab.style.setProperty('--mouse-y', (e.clientY - rect.top) + 'px');
    }, { passive: true });

    let touchStartX = 0;
    tabsContainer.addEventListener('touchstart', (e) => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
    tabsContainer.addEventListener('touchend', (e) => {
        const diff = e.changedTouches[0].screenX - touchStartX;
        const i = TAB_TYPES.indexOf(currentTab);
        if (i === -1) return;
        if (diff > 35) switchTab(TAB_TYPES[(i + 1) % TAB_TYPES.length]);
        else if (diff < -35) switchTab(TAB_TYPES[(i - 1 + TAB_TYPES.length) % TAB_TYPES.length]);
    }, { passive: true });

    /* menu "more" */
    const moreBtn = document.querySelector('.more-btn');
    const menu = document.querySelector('.menu');
    moreBtn.onclick = () => menu.classList.toggle('show');
    window.addEventListener('click', (e) => {
        if (!moreBtn.contains(e.target) && !menu.contains(e.target)) menu.classList.remove('show');
    });

    /* wyszukiwarka (debounce) */
    let searchTimer = 0;
    $('locate-input').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(runSearch, 120);
    });

    /* kolor kursora – tylko 2 elementy zamiast zmiany zmiennej na :root
       (zmiana na :root przeliczała style całej strony co sekundę) */
    let colorIndex = 0;
    setInterval(() => {
        if (document.hidden) return;
        colorIndex = (colorIndex + 1) % CURSOR_COLORS.length;
        const c = CURSOR_COLORS[colorIndex];
        editor.style.caretColor = c;
        animEl.style.setProperty('--current-cursor-color', c);
    }, 1000);

    /* zapis przy zamknięciu / zmianie karty */
    document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
    window.addEventListener('pagehide', save);
    $('new-file-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmCreateItem(); });

    initDrag();
    resetConsole();
    schedule();
}

init();