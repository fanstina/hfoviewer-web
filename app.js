// HFO Viewer Lite (web) - page logic.  Analysis runs in worker.js (Python / Pyodide).
"use strict";
const MAX_BYTES = 500 * 1024 * 1024;
const COLORS = ["#0aa2c0", "#e07b00", "#b55fd6", "#2e9e44", "#d23c3c", "#6d7fd8", "#c49a00", "#7f7f7f",
                "#00897b", "#ad1457", "#5d4037", "#1565c0"];
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- worker calls
const BUILD = "web-31";
const worker = new Worker("worker.js?" + BUILD);
let lastStatus = Date.now();
let nextId = 1;
const pending = new Map();
let engine = "starting";            // starting / ready / failed
function engineFailed(msg) {
  if (engine === "failed") return;
  engine = "failed";
  $("boot").textContent = "The analysis engine could not start: " + msg;
  $("boot").style.color = "#b3261e";
  $("overlay").classList.add("hidden");
  toast("The analysis engine could not start: " + msg, true);
  for (const [id, p] of pending) { pending.delete(id); p.reject(new Error(msg)); }
}
function bootStatus(text) {
  $("boot").textContent = text;
  if (!$("overlay").classList.contains("hidden") && engine === "starting") $("ovText").textContent = "Starting: " + text;
}
worker.onerror = (e) => { e.preventDefault(); engineFailed(e.message || "the worker script failed to load"); };
bootStatus("Starting the worker (" + BUILD + ")...");
setTimeout(() => { if (engine === "starting" && Date.now() - lastStatus > 14000)
  bootStatus($("boot").textContent + "  - no answer: the browser may be blocking cdn.jsdelivr.net, or this browser cannot run it (try Chrome or Firefox)."); }, 15000);
setTimeout(() => { if (engine === "starting") bootStatus($("boot").textContent + "  (still loading - a slow connection can take a few minutes)"); }, 90000);
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === "status") { lastStatus = Date.now(); bootStatus(m.text); return; }
  if (m.type === "ready") {
    engine = "ready"; $("ver").textContent = m.version || "";
    const c = m.check;
    $("boot").textContent = "Ready.";
    if (c && !c.ok) {           // the self-check speaks only when something is wrong
      $("boot").textContent = "Ready, but the band-pass filter check FAILED in this browser.";
      $("boot").style.color = "#b3261e"; toast("Band-pass filter check failed in this browser - results are not reliable.", true);
    }
    return; }
  if (m.type === "fatal") { engineFailed(m.error); return; }
  const p = pending.get(m.id);
  if (!p) return;
  if (m.type === "progress") { if (p.onProgress) p.onProgress(m.pct, m.text); return; }
  pending.delete(m.id);
  if (m.type === "result" && m.bin) p.resolve({ ...JSON.parse(m.json), bin: m.bin });
  else if (m.type === "result") p.resolve(m.json.startsWith("{") || m.json.startsWith("[") ? JSON.parse(m.json) : m.json);
  else p.reject(new Error(m.error));
};
function py(fn, args = {}, opts = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress: opts.onProgress });
    worker.postMessage({ id, fn, args, file: opts.file, files: opts.files, brainFiles: opts.brainFiles });
  });
}
async function task(title, fn, args, opts = {}) {
  $("ovTitle").textContent = title; $("ovText").textContent = ""; $("ovBar").style.width = "3%";
  $("overlay").classList.remove("hidden");
  if (engine === "starting") $("ovText").textContent = "Starting: " + $("boot").textContent;
  try {
    return await py(fn, args, { ...opts, onProgress: (v, t) => {
      $("ovBar").style.width = Math.max(3, Math.min(100, v)) + "%"; if (t) $("ovText").textContent = t; } });
  } finally { $("overlay").classList.add("hidden"); }
}
function toast(msg, err = false) {
  const t = $("toast"); t.textContent = msg; t.classList.toggle("err", err); t.classList.remove("hidden");
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.add("hidden"), err ? 7000 : 3000);
}
const fail = (e) => toast(e.message || String(e), true);

// ---------------------------------------------------------------- state
const S = { head: null, info: null, ev: null, cl: null, t0: 0, win: 2, which: "raw", row0: 0, gain: 1, evIdx: 0,
            sel: new Set(), visible: null, lastSel: null };

// ---------------------------------------------------------------- open a file
$("drop").onclick = () => $("file").click();
$("btnFolder").onclick = () => $("folder").click();
$("file").onchange = () => { if ($("file").files.length) openFiles([...$("file").files]); $("file").value = ""; };
$("folder").onchange = () => { if ($("folder").files.length) openFiles([...$("folder").files]); $("folder").value = ""; };
["dragenter", "dragover"].forEach((k) => $("drop").addEventListener(k, (e) => { e.preventDefault(); $("drop").classList.add("over"); }));
["dragleave", "drop"].forEach((k) => $("drop").addEventListener(k, (e) => { e.preventDefault(); $("drop").classList.remove("over"); }));
$("drop").addEventListener("drop", (e) => { const f = [...e.dataTransfer.files]; if (f.length) openFiles(f); });

// a recording and the files that belong to it (BrainVision .eeg/.vmrk, EEGLAB .fdt, BIDS side files)
const REC = /\.(edf|vhdr|set|mat|csv|tsv|txt|npy|asc|dat)$/i;
const SIDE = /_(channels|events|electrodes|scans)\.tsv$|_(eeg|ieeg|coordsystem)\.json$/i;
const BIG = 2 * MAX_BYTES;                   // a folder: files past this are never passed on
function choose(names) {
  if (names.length === 1) return Promise.resolve(names[0][0]);
  $("pickList").innerHTML = names.map(([n, mb], i) => `<option value="${esc(n)}"${i ? "" : " selected"}>${esc(mask(n))}  (${mb} MB)</option>`).join("");
  $("pickBox").classList.remove("hidden");
  return new Promise((res) => {
    const done = (v) => { $("pickBox").classList.add("hidden"); res(v); };
    $("pickOk").onclick = () => done($("pickList").value);
    $("pickList").ondblclick = () => done($("pickList").value);
    $("pickCancel").onclick = () => done(null);
  });
}
function matrixInfo(h) {
  const n = h.needs;
  $("infoShape").textContent = `${mask(h.name)}: ${n.samples.toLocaleString()} samples \u00d7 ${n.channels} channels` +
    (n.transposed ? " (it had more columns than rows, so rows were taken as channels)" : "") + ". The file has no sampling rate.";
  $("iFs").value = ""; $("iType").value = h.mode; $("iUnit").value = n.unit; $("iT").checked = false;
  $("iTnote").textContent = n.channels > 512 ? "many channels: rows and columns may be swapped" : "";
  $("iNames").value = h.channels.every((c, i) => c === String(i + 1)) ? "" : h.channels.join(", ");
  $("infoBox").classList.remove("hidden"); setTimeout(() => $("iFs").focus(), 50);
  return new Promise((res) => {
    const done = (v) => { $("infoBox").classList.add("hidden"); res(v); };
    $("iOk").onclick = () => {
      const fs = +$("iFs").value;
      if (!(fs > 0)) { $("iFs").focus(); return toast("Enter the sampling rate in Hz.", true); }
      done({ fs, unit: $("iUnit").value, transpose: $("iT").checked, mode: $("iType").value,
             names: $("iNames").value.split(/[,\t;\n]+/).map((x) => x.trim()).filter(Boolean) });
    };
    $("iCancel").onclick = () => done(null);
  });
}
async function openFiles(list) {
  list = list.filter((f) => !/^\./.test(f.name) && f.size < BIG);
  const recs = list.filter((f) => REC.test(f.name) && !SIDE.test(f.name));
  if (!recs.length) return toast("No recording among these files. Open EDF, BrainVision (.vhdr), EEGLAB (.set), .mat, or a data matrix (.csv, .tsv, .txt, .npy).", true);
  if (list.length > 1 && recs.length > 1) {          // more than one recording: ask which (the worker sees them all)
    let names;
    try { names = await py("recordings", { path: "." }, { files: list }); } catch (e) { return fail(e); }
    const pick = await choose(names);
    if (!pick) return;
    return openFile(list.find((f) => f.name === pick), list);
  }
  return openFile(recs[0], list);
}

async function openFile(f, all) {
  if (dirty() && !confirm("Open another recording? The current detections and clusters are not kept.")) return;
  try {
    let h = await task("Reading " + mask(f.name), "open_file", {}, { file: f, files: all || [f] });
    if (h.needs) {
      const a = await matrixInfo(h);
      if (!a) return;
      h = await task("Reading " + mask(f.name), "set_info", { fs: a.fs, unit: a.unit, transpose: a.transpose, names: a.names });
      h.mode = a.mode;
    }
    S.head = h; S.info = S.ev = S.cl = null;
    $("start").classList.add("hidden"); $("app").classList.remove("hidden");
    $("recname").textContent = mask(h.name); document.title = mask(h.name) + " \u00b7 HFO Viewer Lite (web)";
    $("dtype").value = h.mode;
    recMeta();
    S.bad = new Set(h.bad || []);
    montages();
    $("cardLoad").classList.remove("hidden"); $("btnDetect").disabled = true; $("btnCluster").disabled = true; $("btnCsv").disabled = true;
    $("detSummary").textContent = ""; clearCanvases();
  } catch (e) { return fail(e); }
  loadChannels();                // all channels, default montage: the signal right away (Load again to change)
}
function recMeta() {
  const h = S.head;
  $("recmeta").textContent = `${h.channels.length} channels | ${h.fs} Hz | ${clock(h.duration_s)} | ${h.size_mb} MB | ${h.mode === "scalp" ? "scalp EEG" : "iEEG"}`;
}
function montages() {
  const h = S.head, m = h.mode === "scalp" ? (h.montages_scalp || h.montages) : (h.montages_ieeg || h.montages);
  $("montage").innerHTML = m.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
}
$("dtype").addEventListener("change", () => { S.head.mode = $("dtype").value; recMeta(); montages(); loadDue(true); });

// leaving the page drops the recording and all results: ask first
function dirty() { return !!(S.head || S.info); }
window.addEventListener("beforeunload", (e) => {
  if (!dirty() || S.leaving) return;
  e.preventDefault(); e.returnValue = "";     // the browser shows its own "Leave site?" dialog
  return "";
});
function loadDue(on) {
  $("loadHint").classList.toggle("due", on);
  $("loadHint").textContent = on ? "Not applied yet: press Load." : "Changed channels, montage or notch? Press Load to apply.";
}
$("chAll").onclick = () => setChecked(S.info ? S.info.channels.map((_, i) => i) : [], true);
$("chNone").onclick = () => setChecked(S.info ? S.info.channels.map((_, i) => i) : [], false);
$("chHidOut").onclick = () => {
  const hid = [...S.hidden].filter((c) => S.current.has(c));
  if (!hid.length) return toast("No hidden channel is in the analysis.");
  setChecked(hid, false);
};
$("montage").addEventListener("change", () => loadDue(true));
$("notch").addEventListener("change", () => loadDue(true));
$("btnClose").onclick = async () => {
  if (S.ev && !confirm("Close this recording? Detections and clusters not exported are lost.")) return;
  await py("close"); S.leaving = true; location.reload();
};

$("btnLoad").onclick = () => loadChannels();
async function loadChannels() {
  try {
    S.info = await task("Loading channels", "load", { sel: null, montage: $("montage").value, mode: S.head.mode, notch_hz: +$("notch").value });
    S.ev = S.cl = null; S.t0 = 0; S.row0 = 0; S.sel = new Set(); S.visible = null; S.hidden = new Set(); S.locked = new Set();
    // channels marked bad (BIDS channels.tsv) start unchecked: also the derivations that use them
    const part = (n) => String(n).split(/[-\s]+/).filter(Boolean);
    S.current = new Set(S.info.channels.map((_, i) => i).filter((i) => !part(S.info.channels[i]).some((p) => S.bad && S.bad.has(p)) && !(S.bad && S.bad.has(S.info.channels[i]))));
    S.info.channels.forEach((_, i) => { if (!S.current.has(i)) S.hidden.add(i); });
    if (S.current.size < S.info.channels.length) await py("set_current", { chans: [...S.current] });
    renderViewList();
    const p = S.info.params;
    $("pLo").value = p.filter_low; $("pHi").value = p.filter_high; $("pTh").value = p.param;
    if (p.art_step_on !== undefined) { $("pArtStep").checked = !!p.art_step_on; $("pArtCom").checked = !!p.art_common_on; }
    $("pWin").value = p.wdLgth; $("pOv").value = p.overlap; $("pType").value = p.detection_type;
    $("btnDetect").disabled = false;
    $("detSummary").textContent = `${S.info.channels.length} channels loaded.`;
    loadDue(false);
    showTab("signal");
    detHead();
    tourFirstTime();
  } catch (e) { fail(e); }
}

// ---------------------------------------------------------------- detection
$("btnDetect").onclick = async () => {
  try {
    await py("set_params", { d: { filter_low: +$("pLo").value, filter_high: +$("pHi").value, param: +$("pTh").value,
      wdLgth: +$("pWin").value, overlap: +$("pOv").value, detection_type: $("pType").value,
      art_step_on: $("pArtStep").checked, art_common_on: $("pArtCom").checked } });
    S.ev = await task("Detecting events", "detect");
    S.nDet = S.ev.n;
    S.cl = null; S.evIdx = 0; S.evPos = 0; S.evSub = null;
    const top = S.ev.n ? S.ev.counts.map((c, i) => [c, i]).sort((a, b) => b[0] - a[0]).slice(0, 3)
      .map(([c, i]) => `${S.info.channels[i]} (${c})`).join(", ") : "";
    $("detSummary").innerHTML = `<b>${S.ev.n}</b> events` + (top ? `<br>most: ${esc(top)}` : "") +
      (S.ev.artifacts ? `<br><span title="Settings: Leave out artifacts">${esc(S.ev.artifacts)}</span>` : "");
    if (S.ev.artifacts) toast(`${S.ev.n} events; ${S.ev.artifacts}.`);
    $("btnCluster").disabled = !S.ev.n; $("btnCsv").disabled = !S.ev.n;
    if (S.ev.n) { showTab("events"); showEvent(0); } else drawSignal();
    drawCounts(); drawClusters(); syncRound();
  } catch (e) { fail(e); }
};

// ---------------------------------------------------------------- tabs
document.querySelectorAll("nav.tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
function showTab(t) {
  setTimeout(fitNav, 0);
  document.querySelectorAll("nav.tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
  ["signal", "events", "clusters", "tools"].forEach((k) => $("tab-" + k).classList.toggle("hidden", k !== t));
  redraw();
}
function redraw() { syncRound(); drawSignal(); drawEvent(); drawCounts(); drawClusters(); drawBrain(); }
window.addEventListener("resize", () => { clearTimeout(redraw.h); redraw.h = setTimeout(redraw, 120); });

// ---------------------------------------------------------------- canvas helpers
function ctxOf(id) {
  const c = $(id), r = c.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  if (!r.width || !r.height) return null;
  c.width = Math.round(r.width * d); c.height = Math.round(r.height * d);
  const g = c.getContext("2d"); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, r.width, r.height);
  g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif";
  return { g, w: r.width, h: r.height };
}
function clearCanvases() { ["cvSignal", "cvEvent", "cvCounts", "cvScatter", "cvSpatial", "cvClEvent", "cvClTf"].forEach((id) => ctxOf(id)); $("cTable").innerHTML = ""; }
function axisX(g, x0, x1, y, t0, t1, n = 8) {
  g.fillStyle = "#6b7380"; g.strokeStyle = "#e6e9ed"; g.textAlign = "center";
  const step = nice((t1 - t0) / n);
  for (let t = Math.ceil(t0 / step) * step; t <= t1 + 1e-9; t += step) {
    const x = x0 + (t - t0) / (t1 - t0) * (x1 - x0);
    g.fillText(+t.toFixed(3) + "", x, y + 14);
  }
}
function nice(v) { const p = 10 ** Math.floor(Math.log10(v)); const m = v / p; return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p; }

// ---------------------------------------------------------------- signal view
// S.visible: channels shown (in order); S.sel: selected channels; S.geo: layout of the last drawing
let sigReq = 0;
function visibleChans() {           // the channels drawn: all loaded ones but the hidden
  const n = S.info ? S.info.channels.length : 0;
  S.hidden = S.hidden || new Set(); S.locked = S.locked || new Set();
  if (!S.current) S.current = new Set([...Array(n).keys()]);
  return [...Array(n).keys()].filter((c) => !S.hidden.has(c) && S.current.has(c));
}
// ---- the list of the loaded channels: name (click: the view goes there), eye (hide / show), lock
const EYE = (struck) => `<svg viewBox="0 0 16 16"><path d="M1.5 8 Q8 1.5 14.5 8 Q8 14.5 1.5 8 Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/>${struck ? '<path d="M3 13 L13 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' : ""}</svg>`;
const LOCK = (closed) => `<svg viewBox="0 0 16 16"><rect x="3.5" y="7.2" width="9" height="7" rx="1.5" fill="${closed ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.4"/><path d="M5.3 7.2 V5 Q8 0.8 10.7 5 ${closed ? "V7.2" : "V5.6"}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
function renderViewList() {
  const box = $("viewlist"); if (!box) return;
  const card = $("cardView");
  if (!S.info) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  S.hidden = S.hidden || new Set(); S.locked = S.locked || new Set();
  if (!S.current) S.current = new Set(S.info.channels.map((_, i) => i));
  box.innerHTML = S.info.channels.map((c, i) => {
    const hid = S.hidden.has(i), lk = S.locked.has(i), on = S.current.has(i);
    return `<div class="vrow${hid || !on ? " hid" : ""}${S.sel.has(i) ? " sel" : ""}" data-i="${i}"><span class="tk${on ? " on" : ""}" title="${on ? "Used for analysis: click to leave it out" : "Not analysed: click to use it"}"></span><span class="nm">${esc(c)}</span>` +
      `<span class="ic eye${hid ? " on" : ""}" style="color:${hid ? "#8a9aab" : "#c9d3dd"}" title="${hid ? "Show" : "Hide"}">${EYE(hid)}</span>` +
      `<span class="ic lock${lk ? " on" : ""}" style="color:${lk ? "#475a6c" : "#c9d3dd"}" title="${lk ? "Unlock" : "Lock"}">${LOCK(lk)}</span></div>`;
  }).join("");
  const n = S.info.channels.length;
  const hidOnly = [...S.hidden].filter((c) => S.current.has(c)).length;
  $("viewCount").textContent = `${S.current.size} of ${n} used` + (hidOnly ? ` \u00b7 ${hidOnly} hidden` : "") +
    (S.locked.size ? ` \u00b7 ${S.locked.size} locked` : "");
}
async function setChecked(list, on) {
  const ch = list.filter((c) => !S.locked.has(c) && S.current.has(c) !== on);
  if (!ch.length) { if (list.some((c) => S.locked.has(c))) toast("Locked - unlock to change."); return; }
  if (!on && ch.length >= S.current.size) return toast("At least one channel stays in the analysis.");
  S.hidByUn = S.hidByUn || new Set();
  ch.forEach((c) => {
    if (on) { S.current.add(c); if (S.hidByUn.has(c)) { S.hidden.delete(c); S.hidByUn.delete(c); } }
    else { S.current.delete(c); if (!S.hidden.has(c)) { S.hidden.add(c); S.hidByUn.add(c); } S.sel.delete(c); } });
  try { await py("set_current", { chans: [...S.current] }); } catch (e) { return fail(e); }
  renderViewList(); drawSignal();
  if (S.ev) $("detSummary").innerHTML += `<br><span class="mute">Channels changed: Detect again to update the events.</span>`;
}
function hideChans(list) {
  const drop = list.filter((c) => !S.locked.has(c));
  if (!drop.length) return toast("Locked - unlock to hide.");
  if (visibleChans().every((c) => drop.includes(c))) return toast("At least one channel stays shown.");
  drop.forEach((c) => { S.hidden.add(c); S.sel.delete(c); });
  renderViewList(); drawSignal();
}
function showChans(list) {
  const off = list.filter((c) => !S.current.has(c) && !S.locked.has(c));
  if (off.length) return setChecked(off, true);            // (an unchecked channel shows when it is checked)
  list.filter((c) => !S.locked.has(c)).forEach((c) => S.hidden.delete(c)); renderViewList(); drawSignal();
}
function showOnly(list) {
  const keep = new Set(list);
  S.info.channels.forEach((_, c) => { if (!S.locked.has(c) && S.current.has(c)) { keep.has(c) ? S.hidden.delete(c) : S.hidden.add(c); } });
  S.row0 = 0; renderViewList(); drawSignal();
}
function lockChans(list, on) { list.forEach((c) => (on ? S.locked.add(c) : S.locked.delete(c))); renderViewList(); }
function goToChan(c) {
  if (!S.current.has(c)) return toast(`${S.info.channels[c]} is not checked - click its mark to use and show it.`);
  if (S.hidden.has(c)) return toast(`${S.info.channels[c]} is hidden - click the eye to show it.`);
  const vis = visibleChans(), rows = +$("tRows").value, j = vis.indexOf(c);
  if (j < S.row0 || j >= S.row0 + rows) S.row0 = j;
  showTab("signal");
}
$("viewlist").addEventListener("click", (e) => {
  const row = e.target.closest(".vrow"); if (!row) return;
  const c = +row.dataset.i;
  if (e.target.closest(".tk")) return setChecked([c], !S.current.has(c));
  if (e.target.closest(".eye")) { if (S.locked.has(c)) return toast(`${S.info.channels[c]} is locked - unlock it first.`);
    return S.hidden.has(c) ? showChans([c]) : hideChans([c]); }
  if (e.target.closest(".lock")) return lockChans([c], !S.locked.has(c));
  if (!S.hidden.has(c)) selectChannel(c, e.shiftKey, e.metaKey || e.ctrlKey, true);
  goToChan(c);
});
$("viewlist").addEventListener("contextmenu", (e) => {
  const row = e.target.closest(".vrow"); if (!row) return;
  e.preventDefault();
  const c = +row.dataset.i;
  if (!S.sel.has(c) && !S.hidden.has(c)) { S.sel.clear(); S.sel.add(c); S.lastSel = c; paintSignal(); renderViewList(); }
  chanMenu(e.clientX, e.clientY, S.sel.has(c) ? [...S.sel] : [c]);
});
function chanMenu(x, y, list) {
  const n = list.length, what = n === 1 ? S.info.channels[list[0]] : n + " channels";
  showMenu(x, y, [
    [`Hide ${what}`, list.some((c) => !S.hidden.has(c)), () => hideChans(list)],
    [`Show ${what}`, list.some((c) => S.hidden.has(c)), () => showChans(list)],
    [`Show only ${what}`, true, () => showOnly(list)],
    ["Show all channels", S.hidden.size > 0, () => showOnly(S.info.channels.map((_, i) => i))],
    null,
    [`Use ${what} (check)`, list.some((c) => !S.current.has(c)), () => setChecked(list, true)],
    [`Leave ${what} out (uncheck)`, list.some((c) => S.current.has(c)), () => setChecked(list, false)],
    ["Leave out all hidden channels", [...S.hidden].some((c) => S.current.has(c)), () => $("chHidOut").click()],
    [`Lock ${what}`, list.some((c) => !S.locked.has(c)), () => lockChans(list, true)],
    [`Unlock ${what}`, list.some((c) => S.locked.has(c)), () => lockChans(list, false)],
    null,
    [`Time-frequency maps of ${what}`, true, () => openTfm(list)],
    [`Periodogram / spectrogram of ${what}`, true, () => openSpec(list)],
    ["Look at this window on the channel (time-frequency, statistics)", n === 1, () => openSegment(list[0], S.t0, S.t0 + S.win)],
    ["Clear selection", S.sel.size > 0, () => { S.sel.clear(); paintSignal(); renderViewList(); $("selInfo").textContent = ""; }],
  ]);
}
async function drawSignal() {
  if (!S.info || $("tab-signal").classList.contains("hidden")) return;
  const vis = visibleChans(), rows = +$("tRows").value;
  S.row0 = Math.max(0, Math.min(S.row0, Math.max(0, vis.length - rows)));
  const chans = vis.slice(S.row0, S.row0 + rows);
  const dur = S.info.duration_s;
  S.t0 = Math.max(0, Math.min(S.t0, Math.max(0, dur - S.win)));
  $("tPos").value = S.t0.toFixed(2);
  $("tPos").title = `${clock(S.t0)} - ${clock(Math.min(dur, S.t0 + S.win))} of ${clock(dur)}`;
  $("tInfo").textContent = `ch ${S.row0 + 1}-${S.row0 + chans.length} of ${vis.length}` +
    (vis.length < S.info.channels.length ? ` (${S.info.channels.length - vis.length} hidden)` : "");
  renderViewList();
  $("selInfo").textContent = S.sel.size ? `Selected: ${[...S.sel].slice(0, 4).map((c) => S.info.channels[c]).join(", ")}${S.sel.size > 4 ? ` +${S.sel.size - 4}` : ""}` : "";
  const req = ++sigReq;
  let tr;
  try {
    tr = await py("trace", { t0: S.t0, width: S.win, chans, which: S.which, max_points: 2400,
      hp: +$("vHp").value || 0, lp: +$("vLp").value || 0, notch: +$("vNotch").value || 0 });
  } catch (e) { return fail(e); }
  if (req !== sigReq) return;
  S.lastTrace = tr;
  paintSignal();
}
function paintSignal() {
  const tr = S.lastTrace; if (!tr) return;
  const chans = tr.chans;
  const c = ctxOf("cvSignal"); if (!c) return;
  const { g, w, h } = c, L = 110, R = w - 8, T = 6, B = h - 22, rh = (B - T) / Math.max(1, chans.length);
  S.geo = { L, R, T, B, rh, chans };
  const X = (t) => L + (t - S.t0) / S.win * (R - L);
  // selected rows
  chans.forEach((ch, j) => { if (S.sel.has(ch)) { g.fillStyle = "#e3f1fa"; g.fillRect(L, T + rh * j, R - L, rh); } });
  // dragged piece
  if (S.drag && S.drag.moved) {
    const j = chans.indexOf(S.drag.ch);
    if (j >= 0) { g.fillStyle = "rgba(224,123,0,0.18)"; const a = X(Math.min(S.drag.t0, S.drag.t1)), b = X(Math.max(S.drag.t0, S.drag.t1));
      g.fillRect(a, T + rh * j, b - a, rh); }
  }
  g.strokeStyle = "#eef0f3"; g.lineWidth = 1;
  const step = nice(S.win / 10);
  for (let t = Math.ceil(S.t0 / step) * step; t <= S.t0 + S.win; t += step) { g.beginPath(); g.moveTo(X(t), T); g.lineTo(X(t), B); g.stroke(); }
  axisX(g, L, R, B, S.t0, S.t0 + S.win);
  // scale from the typical (median) amplitude, so background stays small and events stand out
  const meds = tr.data.map((d) => { const s = d.map(Math.abs).sort((a, b) => a - b); return s[Math.floor(s.length / 2)] || 0; })
    .sort((a, b) => a - b);
  const amp = (meds[Math.floor(meds.length / 2)] || 1) * (S.which === "raw" ? 6 : 12);
  const k = (rh * 0.45) / amp * S.gain;
  g.save(); g.beginPath(); g.rect(L, T, R - L, B - T); g.clip();
  tr.data.forEach((d, j) => {
    const y0 = T + rh * (j + 0.5), sel = S.sel.has(chans[j]);
    g.strokeStyle = sel ? "#0b63a8" : (S.which === "raw" ? "#2b2f36" : "#1f6fb2"); g.lineWidth = sel ? 1.1 : 0.8; g.beginPath();
    for (let i = 0; i < d.length; i++) { const x = X(tr.t0 + i * tr.dt), y = y0 - d[i] * k; i ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.stroke();
  });
  g.restore();
  chans.forEach((ch, j) => {
    const sel = S.sel.has(ch);
    g.fillStyle = sel ? "#0b63a8" : "#1d2430"; g.font = (sel ? "600 " : "") + "12px -apple-system, 'Segoe UI', Roboto, sans-serif";
    g.textAlign = "right"; g.fillText((sel ? "\u25B8 " : "") + S.info.channels[ch], L - 8, T + rh * (j + 0.5) + 4);
  });
  // events
  S.marks = [];
  if (S.ev && S.ev.n) {
    g.strokeStyle = "#d23c3c"; g.lineWidth = 2; g.fillStyle = "rgba(210,60,60,0.10)";
    for (let i = 0; i < S.ev.n; i++) {
      const t = S.ev.times[i], j = chans.indexOf(S.ev.chan[i]);
      if (j < 0 || t < S.t0 || t > S.t0 + S.win) continue;
      const x = X(t), y0 = T + rh * j;
      g.fillRect(x - 3, y0 + 1, (0.06 / S.win) * (R - L) + 6, rh - 2);
      g.beginPath(); g.moveTo(x, y0 + 1); g.lineTo(x, y0 + Math.min(10, rh * 0.25)); g.stroke();
      S.marks.push([x, y0, y0 + rh, i]);
    }
  }
}
// mouse: click selects, drag on a selected channel opens the piece, right-click menu
function hitSignal(e) {
  const r = $("cvSignal").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, G = S.geo;
  if (!G) return null;
  const j = Math.floor((y - G.T) / G.rh);
  const ch = j >= 0 && j < G.chans.length ? G.chans[j] : null;
  const t = S.t0 + (x - G.L) / (G.R - G.L) * S.win;
  return { x, y, ch, t, inTrace: x >= G.L && x <= G.R };
}
$("cvSignal").addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  const hit = hitSignal(e); if (!hit || hit.ch == null) return;
  S.drag = hit.inTrace && S.sel.has(hit.ch) ? { ch: hit.ch, t0: hit.t, t1: hit.t, x0: hit.x, moved: false } : null;
  S.down = { hit, shift: e.shiftKey, meta: e.metaKey || e.ctrlKey };
});
window.addEventListener("mousemove", (e) => {
  if (!S.drag) return;
  const hit = hitSignal(e); if (!hit) return;
  S.drag.t1 = Math.max(S.t0, Math.min(S.t0 + S.win, hit.t));
  if (Math.abs(hit.x - S.drag.x0) > 5) S.drag.moved = true;
  if (S.drag.moved) { $("cvSignal").style.cursor = "col-resize"; paintSignal(); }
});
window.addEventListener("mouseup", (e) => {
  const d = S.drag, down = S.down; S.drag = null; S.down = null; $("cvSignal").style.cursor = "default";
  if (d && d.moved) { paintSignal(); return openSegment(d.ch, Math.min(d.t0, d.t1), Math.max(d.t0, d.t1)); }
  if (!down || e.target !== $("cvSignal")) return;
  const hit = down.hit;
  const ev = (S.marks || []).find(([mx, y0, y1]) => Math.abs(mx - hit.x) < 6 && hit.y >= y0 && hit.y <= y1);
  if (ev && !down.shift && !down.meta) { showEventAt(ev[3]); return showTab("events"); }
  selectChannel(hit.ch, down.shift, down.meta);
});
function selectChannel(ch, shift, meta, fromList) {
  if (shift && S.lastSel != null) {                      // range in the shown order
    const vis = visibleChans(), a = vis.indexOf(S.lastSel), b = vis.indexOf(ch);
    if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.sel.add(vis[i]);
  } else if (meta) { S.sel.has(ch) ? S.sel.delete(ch) : S.sel.add(ch); }
  else { const only = S.sel.size === 1 && S.sel.has(ch); S.sel.clear(); if (!only) S.sel.add(ch); }
  S.lastSel = ch;
  if (fromList && !shift && !meta) { S.sel.clear(); S.sel.add(ch); }
  renderViewList();
  paintSignal(); $("selInfo").textContent = S.sel.size ? `Selected: ${[...S.sel].slice(0, 4).map((c) => S.info.channels[c]).join(", ")}${S.sel.size > 4 ? ` +${S.sel.size - 4}` : ""}` : "";
}
$("cvSignal").addEventListener("contextmenu", (e) => {
  e.preventDefault();
  const hit = hitSignal(e);
  if (hit && hit.ch != null && !S.sel.has(hit.ch)) { S.sel.clear(); S.sel.add(hit.ch); S.lastSel = hit.ch; paintSignal(); }
  if (S.sel.size) chanMenu(e.clientX, e.clientY, [...S.sel]);
});
function showMenu(x, y, items) {
  const m = $("menu");
  m.innerHTML = ""; 
  items.forEach((it) => {
    if (!it) { m.appendChild(document.createElement("hr")); return; }
    const d = document.createElement("div"); d.textContent = it[0];
    if (!it[1]) d.className = "off"; else d.onclick = () => { hideMenu(); it[2](); };
    m.appendChild(d);
  });
  m.classList.remove("hidden");
  m.style.left = Math.min(x, innerWidth - m.offsetWidth - 8) + "px"; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 8) + "px";
}
function hideMenu() { $("menu").classList.add("hidden"); }
window.addEventListener("mousedown", (e) => { if (!$("menu").contains(e.target)) hideMenu(); });
$("cvSignal").addEventListener("wheel", (e) => {
  if (!S.info || Math.abs(e.deltaY) < Math.abs(e.deltaX)) {               // horizontal: time
    if (Math.abs(e.deltaX) > 20) { e.preventDefault(); page(e.deltaX > 0 ? 0.25 : -0.25); }
    return;
  }
  e.preventDefault(); clearTimeout(S.wheelT);
  S.wheelAcc = (S.wheelAcc || 0) + e.deltaY;
  S.wheelT = setTimeout(() => { const r = Math.round(S.wheelAcc / 40); S.wheelAcc = 0; if (r) { S.row0 += r; drawSignal(); } }, 60);
}, { passive: false });
const page = (f) => { S.t0 += f * S.win; drawSignal(); };
$("tPrev").onclick = () => page(-1); $("tNext").onclick = () => page(1);
$("tFirst").onclick = () => { S.t0 = 0; drawSignal(); };
$("tLast").onclick = () => { S.t0 = 1e12; drawSignal(); };
$("tPos").onchange = () => { S.t0 = +$("tPos").value || 0; drawSignal(); };
$("tWin").onchange = () => { S.win = +$("tWin").value; drawSignal(); };
$("tWhich").onchange = () => { S.which = $("tWhich").value; drawSignal(); };
$("tRows").onchange = () => drawSignal();
["vHp", "vLp", "vNotch"].forEach((id) => ($(id).onchange = () => drawSignal()));
$("tUp").onclick = () => { S.row0 -= +$("tRows").value; drawSignal(); };
$("tDown").onclick = () => { S.row0 += +$("tRows").value; drawSignal(); };
$("tGain0").onclick = () => { S.gain /= 1.5; paintSignal(); };
$("tGain1").onclick = () => { S.gain *= 1.5; paintSignal(); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { hideMenu(); $("segBox").classList.add("hidden"); }
  if (e.target.tagName === "INPUT" || !S.info || !$("segBox").classList.contains("hidden")) return;
  const onSig = !$("tab-signal").classList.contains("hidden"), onEv = !$("tab-events").classList.contains("hidden");
  if (onSig && e.key === "ArrowRight") page(1);
  if (onSig && e.key === "ArrowLeft") page(-1);
  if (onSig && e.key === "ArrowDown") { e.preventDefault(); $("tDown").click(); }
  if (onSig && e.key === "ArrowUp") { e.preventDefault(); $("tUp").click(); }
  if (onEv && e.key === "ArrowRight") showEvent(S.evPos + 1);
  if (onEv && e.key === "ArrowLeft") showEvent(S.evPos - 1);
});

// ---------------------------------------------------------------- time-frequency maps and the piece window
// colour maps: stops, interpolated to 256 entries
const CMAPS = {
  jet: [[0, 0, 0.5], [0, 0, 1], [0, 1, 1], [1, 1, 0], [1, 0, 0], [0.5, 0, 0]],
  hot: [[0.04, 0, 0], [0.7, 0, 0], [1, 0.45, 0], [1, 0.9, 0.1], [1, 1, 1]],
  viridis: [[0.27, 0.0, 0.33], [0.23, 0.32, 0.55], [0.13, 0.57, 0.55], [0.37, 0.79, 0.38], [0.99, 0.91, 0.14]],
  turbo: [[0.19, 0.07, 0.23], [0.16, 0.47, 0.96], [0.1, 0.89, 0.65], [0.66, 0.99, 0.23], [0.98, 0.65, 0.14], [0.48, 0.02, 0.01]],
  gray: [[0, 0, 0], [1, 1, 1]],
  parula: [[0.208, 0.166, 0.529], [0.012, 0.388, 0.882], [0.078, 0.522, 0.831], [0.024, 0.652, 0.757],
           [0.214, 0.725, 0.584], [0.592, 0.749, 0.351], [0.865, 0.725, 0.187], [0.993, 0.787, 0.18], [0.976, 0.983, 0.081]],
};
const LUT = {};
function lut(name) {
  if (LUT[name]) return LUT[name];
  const st = CMAPS[name] || CMAPS.jet, a = [];
  for (let i = 0; i < 256; i++) {
    const x = i / 255 * (st.length - 1), k = Math.min(st.length - 2, Math.floor(x)), f = x - k;
    a.push(st[k].map((v, j) => Math.round(255 * (v + (st[k + 1][j] - v) * f))));
  }
  return (LUT[name] = a);
}
// TF settings shared by the Events tab and the piece window: compute (S.tfo) and display (S.tfd)
// (frequency axis left at "max": events up to 450 Hz, longer data up to 200 Hz)
function tfOpts(top) { return Object.assign({}, S.tfo, { fmax: S.tfo.fmax || top }); }
S.tfo = { method: "stft", fmin: 0, fmax: 0, win_ms: 0, hp_hz: null, cycles: 7, voices: 12, norm: "zh0" };
S.tfd = { cmap: "jet", scale: "auto", vmin: -30, vmax: 0, range: 30, plo: 1, phi: 99.5 };
function tfLimits(tf) {
  const d = S.tfd;
  if (d.scale === "fixed") return [d.vmin, d.vmax];
  const v = tf.vals.filter(Number.isFinite).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.max(0, Math.round(p / 100 * (v.length - 1))))] ?? 0;
  const hi = q(d.phi);
  if (tf.unit === "dB") return [hi - d.range, hi];               // dB: the top `range` dB below the 99.5th percentile
  const lo = tf.method === "wavelet" && tf.unit === "x noise" ? 0 : q(d.plo);
  return [lo, hi > lo ? hi : lo + 1e-6];
}
function drawTF(id, tf, tOff = 0, xlabel = "s", scale = 1) {
  const c = ctxOf(id); if (!c || !tf) return;
  const { g, w, h } = c, L = 46, R = w - 54, T = 4, B = h - 34;
  const [vmin, vmax] = tfLimits(tf), map = lut(S.tfd.cmap);
  const off = document.createElement("canvas"); off.width = tf.cols; off.height = tf.rows;
  const og = off.getContext("2d"), data = og.createImageData(tf.cols, tf.rows);
  for (let r = 0; r < tf.rows; r++) for (let q = 0; q < tf.cols; q++) {
    let v = (tf.vals[r * tf.cols + q] - vmin) / (vmax - vmin); v = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
    const col = map[Math.round(v * 255)], o = ((tf.rows - 1 - r) * tf.cols + q) * 4;
    data.data[o] = col[0]; data.data[o + 1] = col[1]; data.data[o + 2] = col[2]; data.data[o + 3] = 255;
  }
  og.putImageData(data, 0, 0);
  g.imageSmoothingEnabled = true; g.drawImage(off, L, T, R - L, B - T);
  g.strokeStyle = "#d5dae0"; g.strokeRect(L, T, R - L, B - T);
  axisX(g, L, R, B, (tf.t0 + tOff) * scale, (tf.t1 + tOff) * scale, 5);
  // frequency axis: rows are linear (STFT) or logarithmic (wavelet) in frequency
  g.fillStyle = "#6b7380"; g.textAlign = "right"; g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif";
  const F = tf.f, n = F.length, yOf = (r) => B - (r + 0.5) / n * (B - T);
  const ticks = tf.log ? [2, 5, 10, 20, 50, 100, 200, 300, 500, 1000].filter((v) => v >= F[0] && v <= F[n - 1])
                       : (() => { const st = nice((F[n - 1] - F[0]) / 5), a = []; for (let v = Math.ceil(F[0] / st) * st; v <= F[n - 1]; v += st) a.push(v); return a; })();
  ticks.forEach((v) => { let r = 0; while (r < n - 1 && F[r + 1] <= v) r++;
    const fr = r < n - 1 ? (tf.log ? Math.log(v / F[r]) / Math.log(F[r + 1] / F[r]) : (v - F[r]) / (F[r + 1] - F[r])) : 0;
    g.fillText(+v.toPrecision(3) + "", L - 5, yOf(r + fr) + 4); });
  g.save(); g.translate(11, (T + B) / 2); g.rotate(-Math.PI / 2); g.textAlign = "center"; g.fillText("Hz", 0, 0); g.restore();
  g.textAlign = "center"; g.fillText(xlabel, (L + R) / 2, h - 2);
  // colour bar
  const cx = R + 10, cw = 10;
  for (let i = 0; i < 100; i++) { const col = map[Math.round(i / 99 * 255)]; g.fillStyle = `rgb(${col})`; g.fillRect(cx, B - (i + 1) / 100 * (B - T), cw, (B - T) / 100 + 0.5); }
  g.strokeStyle = "#d5dae0"; g.strokeRect(cx, T, cw, B - T);
  g.fillStyle = "#6b7380"; g.textAlign = "left";
  g.fillText(+vmax.toPrecision(3) + "", cx + cw + 3, T + 9); g.fillText(+vmin.toPrecision(3) + "", cx + cw + 3, B);
  if (tf.unit) { g.save(); g.translate(cx + cw + 12, (T + B) / 2); g.rotate(Math.PI / 2); g.textAlign = "center"; g.fillText(tf.unit, 0, 0); g.restore(); }
}
// the TF tool (same controls in the Events tab and the piece window)
function tfTool(el) {
  el.innerHTML = `
  <div class="r"><b>Time-frequency</b>
    <select data-k="method"><option value="stft">STFT</option><option value="wavelet">Wavelet (Morlet)</option></select>
    <select data-d="cmap">${Object.keys(CMAPS).map((k) => `<option>${k}</option>`).join("")}</select>
    <select data-d="scale"><option value="auto">Auto scale</option><option value="fixed">Fixed scale</option></select>
    <span data-show="fixed"><input type="number" data-d="vmin" step="1"> to <input type="number" data-d="vmax" step="1"></span>
    <span data-show="auto"><span data-show="db">range <input type="number" data-d="range" min="3" step="5"> dB</span></span>
    Hz <input type="number" data-k="fmin" min="0" step="10"> &ndash; <input type="number" data-k="fmax" min="0" step="10" placeholder="max">
    <span class="tg">&#9656; Advanced</span></div>
  <div class="adv">
    <div class="r" data-m="stft">STFT window <input type="number" data-k="win_ms" min="0" step="8" placeholder="auto"> ms
      <span class="mute">(0 = auto: 64 ms for events)</span></div>
    <div class="r" data-m="wavelet">Cycles <input type="number" data-k="cycles" min="2" max="30" step="1">
      Voices / octave <input type="number" data-k="voices" min="4" max="48" step="2">
      Normalise <select data-k="norm"><option value="zh0">ZH0 (x robust noise)</option><option value="zscore">z-score per frequency</option><option value="db">dB</option><option value="amp">amplitude</option></select></div>
    <div class="r">High-pass first <input type="number" data-k="hp_hz" min="0" step="1" placeholder="auto"> Hz <span class="mute">(empty = 16 Hz for events, none for pieces)</span></div>
    <div class="r"><span data-show="auto">Percentiles <input type="number" data-d="plo" min="0" max="50" step="1"> &ndash; <input type="number" data-d="phi" min="50" max="100" step="0.5"></span>
      <button data-reset>Defaults</button></div>
  </div>`;
  el.querySelector(".tg").onclick = () => { el.classList.toggle("open");
    el.querySelector(".tg").innerHTML = (el.classList.contains("open") ? "&#9662;" : "&#9656;") + " Advanced"; redrawTF(); };
  el.querySelectorAll("[data-k]").forEach((x) => (x.onchange = () => {
    const k = x.dataset.k, v = x.value;
    S.tfo[k] = x.tagName === "SELECT" ? v : (v === "" ? (k === "hp_hz" ? null : 0) : +v);
    syncTfTools(); recomputeTF(); }));
  el.querySelectorAll("[data-d]").forEach((x) => (x.onchange = () => {
    S.tfd[x.dataset.d] = x.tagName === "SELECT" ? x.value : +x.value; syncTfTools(); redrawTF(); }));
  el.querySelector("[data-reset]").onclick = () => {
    S.tfo = { method: S.tfo.method, fmin: 0, fmax: 0, win_ms: 0, hp_hz: null, cycles: 7, voices: 12, norm: "zh0" };
    S.tfd = { cmap: S.tfo.method === "wavelet" ? "hot" : "jet", scale: "auto", vmin: -30, vmax: 0, range: 30, plo: 1, phi: 99.5 };
    syncTfTools(); recomputeTF(); };
}
function syncTfTools() {
  document.querySelectorAll(".tftool").forEach((el) => {
    el.querySelectorAll("[data-k]").forEach((x) => { const v = S.tfo[x.dataset.k];
      if (document.activeElement !== x) x.value = v == null || (v === 0 && ["fmax", "win_ms"].includes(x.dataset.k)) ? "" : v; });
    el.querySelectorAll("[data-d]").forEach((x) => { if (document.activeElement !== x) x.value = S.tfd[x.dataset.d]; });
    const db = S.tfo.method === "stft" || S.tfo.norm === "db";
    el.querySelectorAll("[data-show]").forEach((x) => { const k = x.dataset.show;
      x.style.display = (k === "db" ? db : S.tfd.scale === k) ? "" : "none"; });
    el.querySelectorAll("[data-m]").forEach((x) => (x.style.display = x.dataset.m === S.tfo.method ? "" : "none"));
  });
}
function redrawTF() { drawEvent(); drawSegment(); }
function recomputeTF() {
  if (evCur && !$("tab-events").classList.contains("hidden")) showEvent(S.evPos);
  if (segCur && !$("segBox").classList.contains("hidden")) openSegment(segCur.ch, segCur.t0, segCur.t0 + segCur.raw.length * segCur.dt, segCur.lo, segCur.hi);
}
tfTool($("tfToolE")); tfTool($("tfToolS")); syncTfTools();
// a method change also picks that method's usual colours
document.querySelectorAll('.tftool [data-k="method"]').forEach((x) => x.addEventListener("change", () => {
  S.tfd.cmap = S.tfo.method === "wavelet" ? "hot" : "jet"; syncTfTools(); }));
function traces(id, parts, opts = {}) {   // parts: [{d, t0, dt, color, title, th}] stacked, sharing the x axis
  const c = ctxOf(id); if (!c) return;
  const { g, w, h } = c, L = 58, R = w - 12, T = 4, B = h - 34, gap = 10;
  const H = (B - T - gap * (parts.length - 1)) / parts.length;
  const p0 = parts[0], t1 = p0.t0 + (p0.d.length - 1) * p0.dt, X = (t) => L + (t - p0.t0) / (t1 - p0.t0 || 1) * (R - L);
  parts.forEach((p, k) => {
    const top = T + k * (H + gap), d = p.d;
    let lo = Math.min(...d, p.th ? -p.th : Infinity), hi = Math.max(...d, p.th || -Infinity);
    const pad = (hi - lo) * 0.08 || 1; lo -= pad; hi += pad;
    const Y = (v) => top + (hi - v) / (hi - lo) * H;
    g.fillStyle = "#fbfcfd"; g.fillRect(L, top, R - L, H);
    // y grid / ticks
    const st = nice((hi - lo) / 4); g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif";
    for (let v = Math.ceil(lo / st) * st; v <= hi; v += st) {
      g.strokeStyle = Math.abs(v) < st / 1e6 ? "#cfd5dc" : "#eef0f3"; g.lineWidth = 1;
      g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(R, Y(v)); g.stroke();
      g.fillStyle = "#6b7380"; g.textAlign = "right"; g.fillText((Math.abs(v) < st / 1e6 ? 0 : +v.toPrecision(3)) + "", L - 5, Y(v) + 4);
    }
    if (opts.mark != null) { g.strokeStyle = "#9aa3ad"; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(X(opts.mark), top); g.lineTo(X(opts.mark), top + H); g.stroke(); g.setLineDash([]); }
    if (p.th) { g.strokeStyle = "#e07b00"; g.setLineDash([5, 4]); [p.th, -p.th].forEach((v) => { g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(R, Y(v)); g.stroke(); }); g.setLineDash([]); }
    g.save(); g.beginPath(); g.rect(L, top, R - L, H); g.clip();
    g.strokeStyle = p.color; g.lineWidth = 1.2; g.beginPath();
    d.forEach((v, i) => { const x = X(p.t0 + i * p.dt); i ? g.lineTo(x, Y(v)) : g.moveTo(x, Y(v)); }); g.stroke(); g.restore();
    g.strokeStyle = "#d5dae0"; g.strokeRect(L, top, R - L, H);
    g.fillStyle = "#3b4350"; g.textAlign = "left"; g.font = "600 12px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillText(p.title, L + 6, top + 15);
    g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif";
  });
  axisX(g, L, R, B, p0.t0, t1, 6);
  g.fillStyle = "#6b7380"; g.textAlign = "center"; g.fillText(opts.xlabel || "Time (s)", (L + R) / 2, h - 2);
}
let segCur = null;
async function openSegment(ch, t0, t1, lo, hi) {
  if (t1 - t0 < 0.02) return;
  try { segCur = await task("Time-frequency map", "segment", { ch, t0, t1, lo: lo ?? null, hi: hi ?? null, tf: tfOpts(200) }); } catch (e) { return fail(e); }
  $("segBox").classList.remove("hidden");
  $("segTitle").textContent = `${segCur.name}, ${segCur.t0.toFixed(3)} - ${(segCur.t0 + segCur.raw.length * segCur.dt).toFixed(3)} s`;
  $("segLo").value = segCur.lo; $("segHi").value = segCur.hi;
  $("segStats").textContent = segCur.stats || "";
  drawSegment();
}
function drawSegment() {
  if (!segCur || $("segBox").classList.contains("hidden")) return;
  traces("cvSeg", [{ d: segCur.raw, t0: segCur.t0, dt: segCur.dt, color: "#2b2f36", title: "raw (mV)" },
                   { d: segCur.filt, t0: segCur.t0, dt: segCur.dt, color: "#1f6fb2", title: `band-passed ${segCur.lo}-${segCur.hi} Hz (mV)` }]);
  drawTF("cvSegTf", segCur.tf, 0, "Time (s)");
}
$("segClose").onclick = () => $("segBox").classList.add("hidden");
$("segApply").onclick = () => { if (segCur) openSegment(segCur.ch, segCur.t0, segCur.t0 + segCur.raw.length * segCur.dt, +$("segLo").value, +$("segHi").value); };
window.addEventListener("resize", () => drawSegment());

// ---------------------------------------------------------------- events
let evCur = null;
// The Events tab goes through all events, or - as the desktop "Review selected" - only the events of the
// clusters selected in the Clusters tab (S.evSub: their event numbers, and a label for the chip).
function evSubChip() {
  const el = $("eSub"); if (!el) return;
  el.innerHTML = S.evSub ? `<span class="chip">${esc(S.evSub.label)}<b id="eSubX" title="Show all events">&times;</b></span>` : "";
  if ($("eSubX")) $("eSubX").onclick = () => { const g = S.evIdx; S.evSub = null; showEvent(g || 0); };
}
function showEventAt(g) {               // by event number; leaves the cluster subset when it is not in it
  if (S.evSub) { const p = S.evSub.list.indexOf(g); if (p >= 0) return showEvent(p); S.evSub = null; }
  return showEvent(g);
}
async function showEvent(p) {
  if (!S.ev || !S.ev.n) return;
  const list = S.evSub ? S.evSub.list : null, n = list ? list.length : S.ev.n;
  if (!n) return;
  S.evPos = Math.max(0, Math.min(n - 1, p));
  S.evIdx = list ? list[S.evPos] : S.evPos;
  evSubChip();
  try { evCur = await py("event", { i: S.evIdx, tf: tfOpts(450) }); } catch (e) { return fail(e); }
  $("eIdx").value = S.evPos + 1; $("eOf").textContent = "of " + n + (list ? ` (event #${S.evIdx + 1} of all ${S.ev.n})` : "");
  const cn = S.cl && S.cl.label && S.cl.label[S.evIdx] >= 0 ? `  |  ${S.cl.names[S.cl.label[S.evIdx]]}` : "";
  $("eWhere").textContent = `${evCur.name}  |  ${evCur.t.toFixed(3)} s${cn}`;
  drawEvent();
}
function drawEvent() {
  if (!evCur || $("tab-events").classList.contains("hidden")) return;
  const dt = 1000 / evCur.fs, t0 = -evCur.pre * dt;                // ms from the event time
  traces("cvEvent", [{ d: evCur.raw, t0, dt, color: "#2b2f36", title: "raw (mV)" },
                     { d: evCur.filt, t0, dt, color: "#1f6fb2", th: evCur.th[0],
                       title: `band-passed ${S.info.params.filter_low}-${S.info.params.filter_high} Hz (\u00b5V), threshold dashed` +
                         (evCur.low_share != null ? `  \u00b7  power below ${Math.round(0.85 * S.info.params.filter_low)} Hz: ${(100 * evCur.low_share).toFixed(1)} %, peak ${Math.round(evCur.peak_hz)} Hz` : "") }],
         { mark: 0, xlabel: "Time from the event (ms)" });
  drawTF("cvEventTf", evCur.tf, -evCur.pre / evCur.fs, "Time from the event (ms)", 1000);
}
$("ePrev").onclick = () => showEvent(S.evPos - 1); $("eNext").onclick = () => showEvent(S.evPos + 1);
$("eFirst").onclick = () => showEvent(0); $("eLast").onclick = () => showEvent(1e9);
$("eIdx").onchange = () => showEvent(+$("eIdx").value - 1);
$("eCluster").onclick = () => { showTab("clusters"); if (!S.cl && !$("btnCluster").disabled) $("btnCluster").click(); };
$("eShow").onclick = () => {
  if (!evCur) return;
  S.t0 = evCur.t - S.win / 2; const rows = +$("tRows").value;
  S.row0 = Math.floor(evCur.chan / rows) * rows; showTab("signal");
};
function bars(id, names, series, colors) {
  // channels with events only, most first, as many as fit (14 px rows); the rest are counted below
  const c = ctxOf(id); if (!c) return;
  const { g, w, h } = c;
  const tot = names.map((_, i) => series.reduce((s, a) => s + a[i], 0));
  const order = tot.map((v, i) => [v, i]).filter((a) => a[0] > 0).sort((a, b) => b[0] - a[0]).map((a) => a[1]);
  const fit = Math.max(1, Math.floor((h - 22) / 16)), shown = order.slice(0, fit);
  g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif";
  const L = Math.min(150, 12 + Math.max(40, ...shown.map((i) => g.measureText(names[i]).width))), R = w - 34, bh = 16;
  const mx = Math.max(1, ...tot);
  shown.forEach((i, r) => {
    const y = 2 + r * bh; let x = L;
    g.fillStyle = "#1d2430"; g.textAlign = "right"; g.fillText(names[i], L - 6, y + 12);
    series.forEach((a, k) => { const wd = a[i] / mx * (R - L); g.fillStyle = colors[k]; g.fillRect(x, y + 3, wd, bh - 5); x += wd; });
    g.fillStyle = "#6b7380"; g.textAlign = "left"; g.fillText(tot[i], x + 4, y + 12);
  });
  g.fillStyle = "#6b7380"; g.textAlign = "left";
  const rest = order.length - shown.length, none = names.length - order.length;
  g.fillText((rest > 0 ? `+ ${rest} more channels with events` : "") + (rest > 0 && none ? " \u00b7 " : "") +
             (none ? `${none} without events` : ""), 4, Math.min(h - 6, 2 + shown.length * bh + 16));
}
function drawCounts() {
  if (!S.ev || !S.ev.n || $("tab-events").classList.contains("hidden")) return;
  bars("cvCounts", S.info.channels, [S.ev.counts], ["#0aa2c0"]);
}

// ---------------------------------------------------------------- clusters
$("btnCluster").onclick = () => runClusters();
async function runClusters() {
  const use = [...document.querySelectorAll("#cFeats input")].filter((c) => c.checked).map((c) => +c.dataset.f);
  try {
    FS.hl.clear();
    S.evSub = null;
    S.cl = await task("Features and clustering", "cluster", { k: +$("cK").value, use: use.length ? use : [0, 1, 8],
                                                               basis: $("cBasis").value });
    syncRound();
    const names = S.cl.feature_names;
    if ($("cX").options.length !== names.length || S.clBasis !== S.cl.basis) {   // new feature set: rebuild
      const opts = names.map((f, i) => `<option value="${i}">${esc(f)}</option>`).join("");
      $("cX").innerHTML = opts; $("cY").innerHTML = opts; $("cZ").innerHTML = opts;
      const ax = S.cl.axes || [S.cl.use[0], S.cl.use[1], S.cl.use[2] ?? Math.min(8, names.length - 1)];
      $("cX").value = ax[0]; $("cY").value = ax[1]; $("cZ").value = ax[2];
      S.clBasis = S.cl.basis;
    }
    $("cFeats").innerHTML = "features: " + names.map((f, i) =>
      `<label title="${esc(S.cl.feature_full[i])}"><input type="checkbox" data-f="${i}" ${S.cl.use.includes(i) ? "checked" : ""}> ${esc(f)}</label>`).join(" ");
    $("cBasisNote").textContent = "features: " + (S.cl.basis === "wavelet" ? "wavelet" : "STFT");
    S.ev = await py("summary");                              // the clustered events (the Events tab follows)
    const nc = S.cl.sizes.reduce((a, b) => a + b, 0);
    if (S.nDet && S.nDet > nc) $("cBasisNote").textContent += ` \u00b7 ${nc} of ${S.nDet} detected events clustered (${S.nDet - nc} without a clear oscillation left out)`;
    CL.pos = 0; CL.chan = null;
    drawClusters(); drawBrain(); showClEvent(0);
  } catch (e) { fail(e); }
}
$("cBasis").onchange = () => {
  if (S.cl && S.cl.basis !== $("cBasis").value) {
    if (window.confirm(`Recalculate the features with the ${$("cBasis").value === "wavelet" ? "wavelet" : "STFT"} basis? (The current clusters are replaced.)`)) runClusters();
    else $("cBasis").value = S.cl.basis;
  }
};
$("cX").onchange = $("cY").onchange = $("cZ").onchange = () => drawScatter();
document.querySelectorAll("input[name=cDim]").forEach((r) => (r.onchange = () => drawScatter()));
// feature space: 2-D, or 3-D (drag to rotate); clicking a point highlights its cluster
const FS = { az: -0.75, el: 0.45, hl: new Set(), pts: [] };
function drawScatter() {
  const cl = S.cl; if (!cl || $("tab-clusters").classList.contains("hidden")) return;
  const three = document.querySelector("input[name=cDim]:checked").value === "3";
  $("cZw").style.display = three ? "" : "none";
  const c = ctxOf("cvScatter"); if (!c) return;
  const { g, w, h } = c;
  const fx = cl.feature[+$("cX").value], fy = cl.feature[+$("cY").value], fz = cl.feature[+$("cZ").value];
  const ext = (a) => { const lo = Math.min(...a), hi = Math.max(...a); return [lo, hi > lo ? hi : lo + 1]; };
  const ex = ext(fx), ey = ext(fy), ez = ext(fz);
  const nx = (v, e) => (v - e[0]) / (e[1] - e[0]);
  const col = (i) => { const lab = cl.label[i]; if (lab < 0) return "#c9cfd6";
    return FS.hl.size && !FS.hl.has(lab) ? "#d9dde2" : COLORS[lab % 12]; };
  const name = (id) => $(id).selectedOptions[0] ? $(id).selectedOptions[0].text : "";
  g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif";
  FS.pts = [];
  if (!three) {
    const L = 52, R = w - 10, T = 10, B = h - 34;
    g.strokeStyle = "#c9cfd6"; g.strokeRect(L, T, R - L, B - T);
    axisX(g, L, R, B, ex[0], ex[1], 6);
    const st = nice((ey[1] - ey[0]) / 5); g.textAlign = "right"; g.fillStyle = "#6b7380";
    for (let v = Math.ceil(ey[0] / st) * st; v <= ey[1]; v += st) g.fillText(+v.toPrecision(3) + "", L - 5, B - nx(v, ey) * (B - T) + 4);
    g.textAlign = "center"; g.fillText(name("cX"), (L + R) / 2, h - 4);
    g.save(); g.translate(12, (T + B) / 2); g.rotate(-Math.PI / 2); g.fillText(name("cY"), 0, 0); g.restore();
    const order = [...fx.keys()].sort((a, b) => (FS.hl.has(cl.label[a]) ? 1 : 0) - (FS.hl.has(cl.label[b]) ? 1 : 0));
    order.forEach((i) => { const x = L + nx(fx[i], ex) * (R - L), y = B - nx(fy[i], ey) * (B - T);
      g.fillStyle = col(i); g.globalAlpha = 0.85; g.beginPath(); g.arc(x, y, 4, 0, 7); g.fill(); FS.pts.push([x, y, i]); });
    g.globalAlpha = 1; focusCaption(g, L + 8, T + 16); return;
  }
  // 3-D: unit cube centred at 0, rotated (azimuth, elevation), orthographic, depth-sorted
  const cx = w / 2, cy = h / 2 - 6, sc = Math.min(w, h) * 0.44;
  const ca = Math.cos(FS.az), sa = Math.sin(FS.az), ce = Math.cos(FS.el), se = Math.sin(FS.el);
  const P = (x, y, z) => { x -= 0.5; y -= 0.5; z -= 0.5;            // x right, y depth, z up
    const x1 = x * ca - y * sa, y1 = x * sa + y * ca;
    return [cx + sc * x1, cy - sc * (z * ce - y1 * se), y1 * ce + z * se]; };
  const E = [[0,0,0,1,0,0],[0,0,0,0,1,0],[0,0,0,0,0,1],[1,1,0,0,1,0],[1,1,0,1,0,0],[1,0,0,1,0,1],[0,1,0,0,1,1],[1,1,1,0,1,1],[1,1,1,1,0,1],[1,1,1,1,1,0],[0,0,1,1,0,1],[0,0,1,0,1,1]];
  g.strokeStyle = "#d5dae0"; g.lineWidth = 1;
  E.forEach(([a, b, c2, d, e2, f]) => { const p = P(a, b, c2), q = P(d, e2, f); g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke(); });
  // floor grid
  g.strokeStyle = "#eef0f3";
  for (let k = 1; k < 5; k++) { const t = k / 5; let p = P(t, 0, 0), q = P(t, 1, 0); g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke();
    p = P(0, t, 0); q = P(1, t, 0); g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(q[0], q[1]); g.stroke(); }
  g.fillStyle = "#3b4350"; g.textAlign = "center";
  const lab = (p, t) => g.fillText(t, p[0], p[1]);
  lab(P(0.5, -0.18, 0), name("cX")); lab(P(-0.18, 0.5, 0), name("cY")); lab(P(-0.08, -0.08, 1.08), name("cZ"));
  g.fillStyle = "#9aa3ad"; g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif";
  [0, 1].forEach((t) => { lab(P(t, -0.07, 0), (+ex[0 + t].toPrecision(2)) + ""); lab(P(-0.07, t, 0), (+ey[t].toPrecision(2)) + "");
    lab(P(-0.05, -0.05, t), (+ez[t].toPrecision(2)) + ""); });
  const pts = fx.map((_, i) => { const p = P(nx(fx[i], ex), nx(fy[i], ey), nx(fz[i], ez)); return [p[0], p[1], p[2], i]; });
  pts.sort((a, b) => b[2] - a[2]);                                     // far first
  const dmin = Math.min(...pts.map((p) => p[2])), dmax = Math.max(...pts.map((p) => p[2]));
  pts.forEach(([x, y, d, i]) => { const f = (d - dmin) / (dmax - dmin || 1);   // near: bigger, opaque
    g.fillStyle = col(i); g.globalAlpha = 0.95 - 0.45 * f; g.beginPath(); g.arc(x, y, 5 - 1.8 * f, 0, 7); g.fill(); FS.pts.push([x, y, i]); });
  g.globalAlpha = 1;
  focusCaption(g, 10, 18);
}
// the selected cluster, and where its events are: the most prominent channel, or "scattered"
function focusLine(k) {
  const f = S.cl.focus && S.cl.focus[k];
  if (!f) return "";
  return f.focal ? "most prominent: " + f.text : f.text === "scattered" ? "scattered (no channel stands out)" : f.text;
}
function focusCaption(g, x, y) {
  if (!S.cl || FS.hl.size !== 1) return;
  const k = [...FS.hl][0], nm = S.cl.names[k];
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.font = "600 13px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillStyle = COLORS[k % 12];
  g.fillText(nm, x, y);
  const w0 = g.measureText(nm + "  ").width;
  g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillStyle = "#1d2430";
  g.fillText("\u00b7 " + focusLine(k), x + w0, y);
}
(() => {
  const cv = $("cvScatter"); let drag = null;
  cv.addEventListener("mousedown", (e) => { drag = { x: e.clientX, y: e.clientY, az: FS.az, el: FS.el, moved: false }; });
  window.addEventListener("mousemove", (e) => {
    if (!drag || document.querySelector("input[name=cDim]:checked").value !== "3") return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    FS.az = drag.az + dx * 0.01; FS.el = Math.max(-1.5, Math.min(1.5, drag.el + dy * 0.01));
    if (drag.moved) drawScatter();
  });
  window.addEventListener("mouseup", (e) => {
    const d = drag; drag = null;
    if (!d || d.moved || e.target !== cv || !S.cl) return;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 64;
    FS.pts.forEach(([px, py, i]) => { const q = (px - x) ** 2 + (py - y) ** 2; if (q < bd) { bd = q; best = i; } });
    const lab = best == null ? -1 : S.cl.label[best];
    if (lab < 0) FS.hl.clear();
    else if (e.metaKey || e.ctrlKey || e.shiftKey) FS.hl.has(lab) ? FS.hl.delete(lab) : FS.hl.add(lab);
    else if (FS.hl.size === 1 && FS.hl.has(lab)) FS.hl.clear();
    else { FS.hl.clear(); FS.hl.add(lab); }
    drawClusters();
  });
})();
function drawClusters() {
  if (!S.cl || $("tab-clusters").classList.contains("hidden")) return;
  const cl = S.cl;
  $("cTable").innerHTML = "<tr><th>Cluster</th><th>Events</th><th>Main channels</th></tr>" + cl.names.map((nm, g) => {
    const top = cl.spatial[g].map((c, i) => [c, i]).sort((a, b) => b[0] - a[0]).slice(0, 3).filter((a) => a[0])
      .map(([c, i]) => `${esc(cl.channels[i])} (${c})`).join(", ");
    return `<tr style="cursor:pointer;${FS.hl.has(g) ? "background:#e3f1fa;font-weight:600" : ""}" data-g="${g}"><td><span class="sw" style="background:${COLORS[g % 12]}"></span>${nm}</td><td>${cl.sizes[g]}</td><td>${top}</td></tr>`;
  }).join("");
  drawScatter();
  drawBrain();
  spatial2();
  if ($("projBox").open) drawProjections();
  const key = [...FS.hl].sort().join(",");
  if (key !== CL.key) { CL.key = key; CL.pos = 0; CL.chan = null; showClEvent(0); } else drawClEvent();
  document.querySelectorAll("#cTable tr[data-g]").forEach((tr) => (tr.onclick = (e) => {
    const g = +tr.dataset.g;
    if (e.metaKey || e.ctrlKey || e.shiftKey) FS.hl.has(g) ? FS.hl.delete(g) : FS.hl.add(g);
    else if (FS.hl.size === 1 && FS.hl.has(g)) FS.hl.clear(); else { FS.hl.clear(); FS.hl.add(g); }
    drawClusters();
  }));
}
// spatial distribution (imagesc): one row per group - all events, and the selected cluster(s) - with a
// cell per channel in recording order, coloured by the event rate (parula)
function shaftOf(name) {                     // the electrode a contact belongs to: letters before the first digit
  const m = String(name).trim().match(/^[A-Za-z' ]+/);
  return (m ? m[0].trim() : String(name)) || String(name);
}
function shafts(names) {                      // runs of one electrode: [name, first, last + 1]
  const out = [];
  names.forEach((n, i) => { const p = shaftOf(n);
    if (out.length && out[out.length - 1][0] === p) out[out.length - 1][2] = i + 1; else out.push([p, i, i + 1]); });
  return out;
}
function spatial2() {
  const cl = S.cl; if (!cl) return;
  const nRows = FS.hl.size ? 2 : 1, stripH = 28, top = 40, blockH = top + stripH + 14;
  $("spBars").style.height = (8 + nRows * blockH + 18) + "px";          // the map takes the height it needs
  const c = ctxOf("cvSpatial"); if (!c) return;
  const { g, w, h } = c;
  const minutes = Math.max(1e-9, (S.info ? S.info.duration_s : 60) / 60);
  const nch = cl.channels.length;
  const all = cl.channels.map((_, i) => cl.spatial.reduce((a, sp) => a + sp[i], 0));
  const sel = [...FS.hl].sort((a, b) => a - b);
  const rows = [{ title: `All events (${cl.sizes.reduce((a, b) => a + b, 0)})`, v: all }];
  if (sel.length) rows.push({ title: (sel.length > 1 ? "Clusters " : "Cluster ") + sel.map((k) => cl.names[k]).join(" + ") +
      ` (${sel.reduce((a, k) => a + cl.sizes[k], 0)})`, v: cl.channels.map((_, i) => sel.reduce((a, k) => a + cl.spatial[k][i], 0)),
      color: sel.length === 1 ? COLORS[sel[0] % 12] : "#1d2430", note: sel.length === 1 ? focusLine(sel[0]) : "" });
  const map = lut("parula"), L = 12, R = w - 12, cw = (R - L) / nch;
  const sh = shafts(cl.channels);
  CL.cells = [];
  g.textBaseline = "alphabetic";
  rows.forEach((row, k) => {
    const y0 = 4 + k * blockH;
    const rate = row.v.map((v) => v / minutes);
    const fin = [...rate].sort((a, b) => a - b);
    let vmax = fin[fin.length - 1] || 1, clipped = false;                 // (as the desktop: one far-off channel clipped)
    if (fin.length > 2 && fin[fin.length - 2] > 0 && fin[fin.length - 1] > 3 * fin[fin.length - 2]) { vmax = 1.5 * fin[fin.length - 2]; clipped = true; }
    // title (+ where the selected cluster is) and colour bar
    g.font = "600 12px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.textAlign = "left"; g.fillStyle = row.color || "#1d2430";
    g.fillText(row.title, L, y0 + 11);
    const cbW = 120, cbX = R - cbW - 70;
    if (row.note) { const tw = g.measureText(row.title + "  ").width;
      g.font = "12px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillStyle = "#1d2430";
      const room = cbX - 22 - (L + tw);                                  // what fits before the colour bar
      let t = "\u00b7 " + row.note;
      if (g.measureText(t).width > room) t = "\u00b7 " + row.note.replace(/ \(.*$/, "");
      while (t.length > 3 && g.measureText(t + "\u2026").width > room) t = t.slice(0, -1);
      if (t !== "\u00b7 " + row.note && t !== "\u00b7 " + row.note.replace(/ \(.*$/, "")) t += "\u2026";
      if (room > 30) g.fillText(t, L + tw, y0 + 11); }
    for (let x = 0; x < cbW; x++) { const q = map[Math.round(x / (cbW - 1) * 255)]; g.fillStyle = `rgb(${q[0]},${q[1]},${q[2]})`; g.fillRect(cbX + x, y0 + 3, 1, 9); }
    g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillStyle = "#6b7380";
    g.textAlign = "right"; g.fillText("0", cbX - 4, y0 + 11);
    g.textAlign = "left"; g.fillText((clipped ? "\u2265 " : "") + (+vmax.toPrecision(2)) + " /min", cbX + cbW + 4, y0 + 11);
    const ys = y0 + top;
    // one bracket per electrode (shaft) above the strip, its name centred on it
    g.strokeStyle = "#6b7380"; g.lineWidth = 1; g.font = "600 11px -apple-system, 'Segoe UI', Roboto, sans-serif";
    g.fillStyle = "#3b4350"; g.textAlign = "center";
    sh.forEach(([nm, a, b]) => {
      const xa = L + a * cw + 1.5, xb = L + b * cw - 1.5, yb = ys - 5;
      g.beginPath(); g.moveTo(xa, ys - 1); g.lineTo(xa, yb); g.lineTo(xb, yb); g.lineTo(xb, ys - 1); g.stroke();
      if (g.measureText(nm).width + 4 <= xb - xa || sh.length <= 12) g.fillText(nm, (xa + xb) / 2, yb - 4);
    });
    // the strip
    rate.forEach((r, i) => {
      const q = map[Math.max(0, Math.min(255, Math.round(r / vmax * 255)))];
      g.fillStyle = `rgb(${q[0]},${q[1]},${q[2]})`;
      g.fillRect(L + i * cw, ys, Math.ceil(cw), stripH);
      CL.cells.push([L + i * cw, L + (i + 1) * cw, ys, ys + stripH, i, row.v[i], r]);
    });
    if (cw >= 3) { g.strokeStyle = "rgba(255,255,255,0.6)"; g.lineWidth = 1;
      for (let i = 1; i < nch; i++) { g.beginPath(); g.moveTo(L + i * cw, ys); g.lineTo(L + i * cw, ys + stripH); g.stroke(); } }
    g.strokeStyle = "#ffffff"; g.lineWidth = 2;                       // a clear gap between electrodes
    sh.slice(1).forEach(([, a]) => { g.beginPath(); g.moveTo(L + a * cw, ys); g.lineTo(L + a * cw, ys + stripH); g.stroke(); });
    g.lineWidth = 1; g.strokeStyle = "#9aa3ad"; g.strokeRect(L, ys, R - L, stripH);
    if (CL.chan != null) { g.strokeStyle = "#d23c3c"; g.lineWidth = 2; g.strokeRect(L + CL.chan * cw, ys - 1, cw, stripH + 2); g.lineWidth = 1; }
    if (CL.hover != null && CL.hover.row === k) { g.strokeStyle = "#1d2430"; g.lineWidth = 1.5;
      g.strokeRect(L + CL.hover.i * cw + 0.5, ys + 0.5, cw - 1, stripH - 1); g.lineWidth = 1; }
  });
  g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif"; g.fillStyle = "#6b7380"; g.textAlign = "left";
  g.fillText("Colour: events per minute.  Point at a cell for its channel; click: its events.", L, Math.min(h - 4, 4 + rows.length * blockH + 10));
}
(() => {
  const cv = $("cvSpatial");
  let tip = $("spTip");
  if (!tip) { tip = document.createElement("div"); tip.id = "spTip"; document.body.appendChild(tip); }
  tip.style.cssText = "position:fixed;z-index:60;pointer-events:none;display:none;background:#fff;color:#111;" +
    "border:1px solid #cfd6de;border-radius:6px;padding:3px 8px;font:12px -apple-system,'Segoe UI',Roboto,sans-serif;" +
    "box-shadow:0 2px 6px rgba(0,0,0,.12);white-space:nowrap";
  const hit = (e) => { if (!CL.cells) return null; const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const k = CL.cells.findIndex(([a, b, c0, c1]) => x >= a && x < b && y >= c0 && y < c1);
    return k < 0 ? null : { q: CL.cells[k], row: Math.floor(k / (S.cl ? S.cl.channels.length : 1)) }; };
  cv.addEventListener("mousemove", (e) => {
    const m = hit(e); cv.style.cursor = m ? "pointer" : ""; cv.title = "";
    const was = CL.hover ? CL.hover.row + ":" + CL.hover.i : "", now = m ? m.row + ":" + m.q[4] : "";
    CL.hover = m ? { row: m.row, i: m.q[4] } : null;
    if (m) {
      const [, , , , i, n, r] = m.q;
      tip.innerHTML = `<b>${esc(S.cl.channels[i])}</b> &nbsp;#${i + 1} &nbsp;\u00b7 ${n} event${n === 1 ? "" : "s"}, ${r.toFixed(2)} /min`;
      tip.style.display = "block"; tip.style.left = (e.clientX + 12) + "px"; tip.style.top = (e.clientY - 30) + "px";
    } else tip.style.display = "none";
    if (was !== now) spatial2();
  });
  cv.addEventListener("mouseleave", () => { tip.style.display = "none"; if (CL.hover) { CL.hover = null; spatial2(); } });
  cv.addEventListener("click", (e) => { if (!S.cl) return; const m = hit(e); const q = m && m.q;
    CL.chan = q && CL.chan !== q[4] ? q[4] : null; CL.pos = 0; spatial2(); showClEvent(0); });
})();
// events of the selected cluster(s) (all when none is selected), optionally of one channel
const CL = { pos: 0, chan: null, key: "", list: [], cur: null, cells: [], hover: null };
function clList() {
  const cl = S.cl; if (!cl) return [];
  const out = [];
  cl.label.forEach((lab, i) => { if (lab >= 0 && (!FS.hl.size || FS.hl.has(lab)) && (CL.chan == null || cl.chan[i] === CL.chan)) out.push(i); });
  return out;
}
async function showClEvent(k) {
  if (!S.cl) return;
  CL.list = clList();
  const sel = [...FS.hl].sort((a, b) => a - b);
  $("clEvTitle").textContent = sel.length ? "Events of " + sel.map((g) => S.cl.names[g]).join(" + ") : "Events (all clusters)";
  $("clChan").innerHTML = CL.chan != null ? `<span class="chip">${esc(S.cl.channels[CL.chan])} only<b id="clChanX" title="all channels">&times;</b></span>` : "";
  if ($("clChanX")) $("clChanX").onclick = () => { CL.chan = null; spatial2(); showClEvent(0); };
  if (!CL.list.length) { CL.cur = null; $("clEvPos").textContent = "none"; $("clEvWhere").textContent = ""; ctxOf("cvClEvent"); ctxOf("cvClTf"); return; }
  CL.pos = Math.max(0, Math.min(CL.list.length - 1, k));
  $("clEvPos").innerHTML = `event <b>${CL.pos + 1}</b> of ${CL.list.length}`;
  const i = CL.list[CL.pos];
  try { CL.cur = await py("event", { i, tf: tfOpts(450) }); CL.cur.i = i; } catch (e) { return fail(e); }
  $("clEvWhere").textContent = `${CL.cur.name} \u00b7 ${CL.cur.t.toFixed(3)} s`;
  drawClEvent();
}
function drawClEvent() {
  const e = CL.cur; if (!e || $("tab-clusters").classList.contains("hidden")) return;
  const dt = 1000 / e.fs, t0 = -e.pre * dt;
  traces("cvClEvent", [{ d: e.raw, t0, dt, color: "#2b2f36", title: "raw (mV)" },
                       { d: e.filt, t0, dt, color: "#1f6fb2", th: e.th[0], title: `band-passed ${S.info.params.filter_low}-${S.info.params.filter_high} Hz (\u00b5V)` }],
         { mark: 0, xlabel: "Time from the event (ms)" });
  drawTF("cvClTf", e.tf, -e.pre / e.fs, "Time from the event (ms)", 1000);
}
$("clPrev").onclick = () => showClEvent(CL.pos - 1);
$("clNext").onclick = () => showClEvent(CL.pos + 1);
$("clOpen").onclick = () => {
  if (!CL.cur) return;
  const sel = [...FS.hl].sort((a, b) => a - b);
  if (sel.length || CL.chan != null) {
    const lab = (sel.length ? sel.map((g) => S.cl.names[g]).join(" + ") : "All clusters") +
      (CL.chan != null ? ` · ${S.cl.channels[CL.chan]}` : "") + " only";
    S.evSub = { list: CL.list.slice(), label: lab };
  } else S.evSub = null;
  showTab("events"); showEvent(S.evSub ? CL.pos : CL.cur.i);
};
$("clShow").onclick = () => {
  if (!CL.cur) return;
  S.t0 = CL.cur.t - S.win / 2; const rows = +$("tRows").value;
  S.row0 = Math.floor(CL.cur.chan / rows) * rows; showTab("signal");
};
// feature projections: every feature (rows) against every other (columns), n x (n-1)
$("projBox").addEventListener("toggle", () => { if ($("projBox").open) setTimeout(drawProjections, 30); });
function drawProjections() {
  const cl = S.cl; if (!cl) return;
  const n = cl.feature.length; if (n < 2) return;
  const cv = $("cvProj"); cv.style.height = Math.max(300, n * 78) + "px";
  const c = ctxOf("cvProj"); if (!c) return;
  const { g, w, h } = c, L = 108, T = 4, cw = (w - L) / (n - 1), ch = (h - T) / n;
  const N = cl.label.length, step = Math.max(1, Math.ceil(N / 2500));
  const idx = []; for (let i = 0; i < N; i += step) idx.push(i);
  const sel = FS.hl;
  idx.sort((a, b) => (sel.has(cl.label[a]) ? 1 : 0) - (sel.has(cl.label[b]) ? 1 : 0));
  const rng = cl.feature.map((f) => { const v = [...f].sort((a, b) => a - b); const lo = v[Math.floor(0.01 * (v.length - 1))], hi = v[Math.floor(0.99 * (v.length - 1))];
    return [lo, hi > lo ? hi : lo + 1]; });
  g.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif";
  for (let r = 0; r < n; r++) {
    g.fillStyle = "#1d2430"; g.textAlign = "right"; g.fillText(cl.feature_names[r], L - 8, T + r * ch + ch / 2 + 4);
    let col = 0;
    for (let q = 0; q < n; q++) {
      if (q === r) continue;
      const x0 = L + col * cw + 2, y0 = T + r * ch + 2, ww = cw - 4, hh = ch - 4;
      g.fillStyle = "#fafbfc"; g.fillRect(x0, y0, ww, hh); g.strokeStyle = "#e3e7ec"; g.strokeRect(x0, y0, ww, hh);
      g.fillStyle = "#9aa3ad"; g.textAlign = "center"; g.fillText("vs " + cl.feature_names[q], x0 + ww / 2, y0 + 11);
      const [xl, xh] = rng[q], [yl, yh] = rng[r];
      idx.forEach((i) => {
        const lab = cl.label[i], faded = sel.size && !sel.has(lab);
        const x = x0 + 3 + (cl.feature[q][i] - xl) / (xh - xl) * (ww - 6), y = y0 + hh - 3 - (cl.feature[r][i] - yl) / (yh - yl) * (hh - 16);
        if (x < x0 || x > x0 + ww || y < y0 + 12 || y > y0 + hh) return;
        g.fillStyle = lab < 0 ? "#c9cfd6" : faded ? "#d9dde2" : COLORS[lab % 12];
        g.fillRect(x - 1.2, y - 1.2, 2.4, 2.4);
      });
      col++;
    }
  }
}
// desktop-only tools: greyed, with a lock; a click says so
document.querySelectorAll("[data-lock]").forEach((el) => (el.onclick = () => $("lockCard").classList.remove("hidden")));
$("lockX").onclick = () => $("lockCard").classList.add("hidden");
$("lockCard").onclick = (e) => { if (e.target === $("lockCard")) $("lockCard").classList.add("hidden"); };

$("btnCsv").onclick = async () => {
  try {
    const txt = await py("events_csv");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([txt], { type: "text/csv" }));
    a.download = mask(S.head.name.replace(/\.edf$/i, "")) + "_events.csv"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  } catch (e) { fail(e); }
};

// ---------------------------------------------------------------- brain (3-D): electrodes and cortex
const B = { data: null, gl: null, az: Math.PI / 2, el: 0.15, src: null, subj: null };
const VIEWS = { left: [Math.PI / 2, 0.15], right: [-Math.PI / 2, 0.15], top: [0, Math.PI / 2 - 0.01],
                front: [Math.PI, 0.1], back: [0, 0.1], bottom: [0, -Math.PI / 2 + 0.01] };
const KEEP_RE = /(\.mrb|\.mrml|\.fcsv|\.mrk\.json|\.json|\.tsv|\.csv|\.mgrid|\.lepto(\.txt)?|\.mat|\.vtk|\.vtp|\.stl|\.obj|\.ply|(^|\/)(lh|rh)\.pial(\.t1)?|(^|\/)orig\.mgz)$/i;
function pickFiles(input) {
  return new Promise((res) => { input.value = ""; input.onchange = () => res([...input.files]); input.click(); });
}
$("btnBrain").onclick = () => { if (!S.info) return toast("Load a recording first.", true); $("brainBox").classList.remove("hidden"); };
$("bCancel").onclick = () => $("brainBox").classList.add("hidden");
$("bFile").onclick = async () => {
  const f = await pickFiles($("fBrainFile")); if (!f.length) return;
  if (f[0].size > 400 * 2 ** 20) toast(`${f[0].name} is ${(f[0].size / 2 ** 20).toFixed(0)} MB - a scene with image volumes; saving only the markups and the brain model is much lighter.`);
  B.src = { files: [{ file: f[0], rel: "e/" + f[0].name }], path: "e/" + f[0].name, label: f[0].name };
  $("bSrc").textContent = f[0].name; $("bLoad").disabled = false;
};
$("bFolder").onclick = async () => {
  const fs = (await pickFiles($("fBrainDir"))).filter((f) => KEEP_RE.test(f.webkitRelativePath || f.name));
  if (!fs.length) return toast("No electrode or surface files found in that folder.", true);
  const top = (fs[0].webkitRelativePath || fs[0].name).split("/")[0];
  B.src = { files: fs.map((f) => ({ file: f, rel: "e/" + (f.webkitRelativePath || f.name) })), path: "e/" + top, label: top + "/ (" + fs.length + " files)" };
  $("bSrc").textContent = B.src.label; $("bLoad").disabled = false;
};
$("bSubj").onclick = async () => {
  const fs = (await pickFiles($("fSubjDir"))).filter((f) => /(^|\/)(surf\/(lh|rh)\.pial(\.T1)?|mri\/orig\.mgz)$/i.test(f.webkitRelativePath || ""));
  if (!fs.length) return toast("No surf/lh.pial or surf/rh.pial in that folder.", true);
  const top = fs[0].webkitRelativePath.split("/")[0];
  B.subj = { files: fs.map((f) => ({ file: f, rel: "s/" + f.webkitRelativePath })), path: "s/" + top };
  $("bSubjName").textContent = top; $("bSubjClear").classList.remove("hidden");
};
$("bSubjClear").onclick = () => { B.subj = null; $("bSubjName").textContent = ""; $("bSubjClear").classList.add("hidden"); };
$("bLoad").onclick = async () => {
  if (!B.src) return;
  $("brainBox").classList.add("hidden");
  try {
    const files = B.src.files.concat(B.subj ? B.subj.files : []);
    const d = await task("Reading electrodes and brain", "brain_load", { path: B.src.path, surface: B.subj ? B.subj.path : null },
                         { brainFiles: files });
    B.data = d; B.mesh = null;
    const msg = `${d.matched} of ${d.n_channels} channels placed` + (d.verts.length ? "" : " (no brain surface)") +
      (d.unmatched.length ? ` - not found: ${d.unmatched.slice(0, 6).join(", ")}${d.unmatched.length > 6 ? " ..." : ""}` : "");
    $("brainNote").textContent = msg + (d.note ? "  \u00b7  " + d.note : "");
    toast(msg, !d.matched);
    document.querySelector("input[name=spView][value=brain]").checked = true; spatialView();
  } catch (e) { fail(e); }
};
document.querySelectorAll("input[name=spView]").forEach((r) => (r.onchange = spatialView));
function spatialView() {
  const brain = document.querySelector("input[name=spView]:checked").value === "brain";
  $("spBars").classList.toggle("hidden", brain); $("spBrain").classList.toggle("hidden", !brain);
  $("brainBar").classList.toggle("hidden", !brain);
  brain ? drawBrain() : drawClusters();
}
$("bView").onchange = () => { [B.az, B.el] = VIEWS[$("bView").value]; drawBrain(); };
["bHemi", "bAlpha", "bLabels"].forEach((id) => $(id).addEventListener("input", () => { if (id === "bHemi") B.mesh = null; drawBrain(); }));
// counts shown: the highlighted clusters, all clusters, or all detected events
function brainCounts() {
  const n = S.info.channels.length, c = new Array(n).fill(0);
  if (S.cl) S.cl.spatial.forEach((a, g) => { if (!FS.hl.size || FS.hl.has(g)) a.forEach((v, i) => (c[i] += v)); });
  else if (S.ev && S.ev.n) S.ev.counts.forEach((v, i) => (c[i] = v));
  return c;
}
function glInit() {
  if (B.gl) return B.gl;
  const cv = $("glBrain");
  const gl = cv.getContext("webgl2", { antialias: true, premultipliedAlpha: false }) || cv.getContext("webgl", { antialias: true, premultipliedAlpha: false });
  if (!gl) { toast("WebGL is not available in this browser: the 3-D brain cannot be drawn.", true); return null; }
  if (!(gl instanceof (window.WebGL2RenderingContext || Object))) gl.getExtension("OES_element_index_uint");
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = (vs, fs) => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p); return p; };
  const V = `attribute vec3 p; attribute vec3 n; uniform mat3 R; uniform vec3 c; uniform float s; uniform vec2 a;
    varying float sh; varying float rim;
    void main(){ vec3 q = R*(p-c); vec3 m = normalize(R*n);
      gl_Position = vec4(q.x*s*a.x, q.y*s*a.y, -q.z*s*0.45, 1.0);
      sh = 0.35 + 0.65*max(dot(m, normalize(vec3(-0.3,0.5,0.8))), 0.0) + 0.15*max(dot(m, vec3(0.0,0.0,1.0)),0.0);
      rim = 1.0 - abs(m.z); }`;
  const F = `precision mediump float; varying float sh; varying float rim; uniform float al;
    void main(){ vec3 col = vec3(0.86,0.84,0.82)*sh; gl_FragColor = vec4(col, al*(0.75+0.5*rim)); }`;
  const PV = `attribute vec3 p; attribute vec3 col; attribute float sz; uniform mat3 R; uniform vec3 c; uniform float s; uniform vec2 a; uniform float dpr;
    varying vec3 vc; void main(){ vec3 q = R*(p-c); gl_Position = vec4(q.x*s*a.x, q.y*s*a.y, 0.0, 1.0); gl_PointSize = sz*dpr; vc = col; }`;
  const PF = `precision mediump float; varying vec3 vc;
    void main(){ vec2 d = gl_PointCoord - 0.5; if (dot(d,d) > 0.25) discard; gl_FragColor = vec4(vc, 1.0); }`;
  B.gl = { gl, brain: prog(V, F), pts: prog(PV, PF), buf: {} };
  return B.gl;
}
function rotation() {      // view rotation: azimuth around z (up), then elevation; RAS -> screen (x right, y up, z to the viewer)
  const ca = Math.cos(B.az), sa = Math.sin(B.az), ce = Math.cos(B.el), se = Math.sin(B.el);
  // camera looking from direction d = (sin az cos el ... ) - build from basic rotations
  const Rz = [ca, -sa, 0, sa, ca, 0, 0, 0, 1];                 // row-major
  const Rx = [1, 0, 0, 0, ce, -se, 0, se, ce];
  const base = [1, 0, 0, 0, 0, 1, 0, -1, 0];                     // RAS: anterior -> into the screen, superior -> up
  const mul = (A, Bm) => { const C = new Array(9).fill(0); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * Bm[3 * k + j]; return C; };
  return mul(Rx, mul(base, Rz));
}
function drawBrain() {
  if ($("spBrain").classList.contains("hidden") || $("tab-clusters").classList.contains("hidden")) return;
  const d = B.data; $("brainEmpty").style.display = d ? "none" : "flex";
  const cv = $("glBrain"), lab = $("cvBrainLab"), r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (!r.width || !r.height) return;
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  lab.width = cv.width; lab.height = cv.height;
  const lg = lab.getContext("2d"); lg.setTransform(dpr, 0, 0, dpr, 0, 0); lg.clearRect(0, 0, r.width, r.height);
  if (!d) return;
  const G = glInit(); if (!G) return; const gl = G.gl;
  // geometry (once per brain / hemisphere choice): positions, normals, indices
  if (!B.mesh) {
    const hemi = $("bHemi").value, V = d.verts, Fc = d.faces, nV = V.length / 3;
    let F = Fc;
    if (hemi !== "both" && d.hemi) { F = []; for (let i = 0; i < Fc.length; i += 3) if (d.hemi[Fc[i]] === hemi) F.push(Fc[i], Fc[i + 1], Fc[i + 2]); }
    const N = new Float32Array(V.length);
    for (let i = 0; i < F.length; i += 3) {
      const a = F[i] * 3, b = F[i + 1] * 3, c = F[i + 2] * 3;
      const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const k of [a, b, c]) { N[k] += nx; N[k + 1] += ny; N[k + 2] += nz; }
    }
    const pts = d.coords.filter(Boolean), all = [];
    for (let i = 0; i < nV; i++) if (!F.length || true) all.push([V[3 * i], V[3 * i + 1], V[3 * i + 2]]);
    const box = (pts.length ? pts : []).concat(F.length ? all : []);
    const lo = [0, 1, 2].map((k) => Math.min(...box.map((p) => p[k]))), hi = [0, 1, 2].map((k) => Math.max(...box.map((p) => p[k])));
    B.center = lo.map((v, k) => (v + hi[k]) / 2); B.radius = Math.max(10, 0.56 * Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]));
    const mk = (target, data) => { const b = gl.createBuffer(); gl.bindBuffer(target, b); gl.bufferData(target, data, gl.STATIC_DRAW); return b; };
    B.mesh = { pos: mk(gl.ARRAY_BUFFER, new Float32Array(V)), nrm: mk(gl.ARRAY_BUFFER, N),
               idx: mk(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(F)), n: F.length };
  }
  const R = rotation(), Rt = [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]];   // column-major for GLSL
  const s = 0.92 / B.radius, asp = [Math.min(1, r.height / r.width), Math.min(1, r.width / r.height)];
  gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(1, 1, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  const uni = (p) => { gl.useProgram(p); gl.uniformMatrix3fv(gl.getUniformLocation(p, "R"), false, Rt);
    gl.uniform3fv(gl.getUniformLocation(p, "c"), B.center); gl.uniform1f(gl.getUniformLocation(p, "s"), s); gl.uniform2fv(gl.getUniformLocation(p, "a"), asp); };
  if (B.mesh.n) {
    const p = G.brain; uni(p);
    const al = 1 - (+$("bAlpha").value) / 100;
    gl.uniform1f(gl.getUniformLocation(p, "al"), al);
    const ap = gl.getAttribLocation(p, "p"), an = gl.getAttribLocation(p, "n");
    gl.bindBuffer(gl.ARRAY_BUFFER, B.mesh.pos); gl.enableVertexAttribArray(ap); gl.vertexAttribPointer(ap, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, B.mesh.nrm); gl.enableVertexAttribArray(an); gl.vertexAttribPointer(an, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, B.mesh.idx);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    gl.colorMask(false, false, false, false); gl.drawElements(gl.TRIANGLES, B.mesh.n, gl.UNSIGNED_INT, 0);   // depth: front surface only
    gl.colorMask(true, true, true, true); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElements(gl.TRIANGLES, B.mesh.n, gl.UNSIGNED_INT, 0);
    gl.disableVertexAttribArray(an);
  }
  // contacts: size and colour by the number of events, drawn on top, far ones first
  const cnt = brainCounts(), mx = Math.max(1, ...cnt), map = lut("jet");
  const P = [];
  d.coords.forEach((c, i) => { if (!c) return;
    const q = [c[0] - B.center[0], c[1] - B.center[1], c[2] - B.center[2]];
    const z = R[6] * q[0] + R[7] * q[1] + R[8] * q[2];
    const x = R[0] * q[0] + R[1] * q[1] + R[2] * q[2], y = R[3] * q[0] + R[4] * q[1] + R[5] * q[2];
    P.push({ i, c, z, sx: r.width / 2 + x * s * asp[0] * r.width / 2, sy: r.height / 2 - y * s * asp[1] * r.height / 2, v: cnt[i] }); });
  P.sort((a, b) => a.z - b.z);
  const pos = new Float32Array(P.length * 3), col = new Float32Array(P.length * 3), sz = new Float32Array(P.length);
  P.forEach((o, k) => { pos.set(o.c, 3 * k);
    const f = o.v / mx, cc = o.v ? map[Math.round(f * 255)].map((u) => u / 255) : [0.62, 0.65, 0.69];
    col.set(cc, 3 * k); sz[k] = o.v ? 7 + 15 * Math.sqrt(f) : 5; });
  const p = G.pts; uni(p); gl.uniform1f(gl.getUniformLocation(p, "dpr"), dpr);
  gl.disable(gl.DEPTH_TEST);
  const bind = (name, data, n) => { const loc = gl.getAttribLocation(p, name); if (loc < 0) return;
    G.buf[name] = G.buf[name] || gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, G.buf[name]); gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, 0, 0); };
  bind("p", pos, 3); bind("col", col, 3); bind("sz", sz, 1);
  gl.drawArrays(gl.POINTS, 0, P.length);
  ["col", "sz"].forEach((nm) => { const l = gl.getAttribLocation(p, nm); if (l >= 0) gl.disableVertexAttribArray(l); });
  // labels of the busiest channels, colour bar
  lg.font = "11px -apple-system, 'Segoe UI', Roboto, sans-serif"; lg.textAlign = "left";
  if ($("bLabels").checked) {
    const top = P.filter((o) => o.v > 0).sort((a, b) => b.v - a.v).slice(0, 12);
    top.forEach((o) => { lg.fillStyle = "rgba(255,255,255,0.8)"; const t = `${S.info.channels[o.i]} (${o.v})`, w = lg.measureText(t).width;
      lg.fillRect(o.sx + 9, o.sy - 9, w + 4, 14); lg.fillStyle = "#1d2430"; lg.fillText(t, o.sx + 11, o.sy + 2); });
  }
  const cx = r.width - 22, T = 14, Bt = Math.min(r.height - 20, 170);
  for (let i = 0; i < 100; i++) { const cc = map[Math.round(i / 99 * 255)]; lg.fillStyle = `rgb(${cc})`; lg.fillRect(cx, Bt - (i + 1) / 100 * (Bt - T), 9, (Bt - T) / 100 + 0.5); }
  lg.fillStyle = "#6b7380"; lg.textAlign = "right"; lg.fillText(mx, cx - 3, T + 8); lg.fillText("0", cx - 3, Bt);
  const what = S.cl ? (FS.hl.size ? [...FS.hl].map((g) => S.cl.names[g]).join(" + ") : "all clusters") : "all events";
  lg.textAlign = "left"; lg.fillStyle = "#3b4350"; lg.font = "600 12px -apple-system, 'Segoe UI', Roboto, sans-serif";
  lg.fillText(`Events per contact: ${what}` + (d.template ? "  (template brain)" : ""), 8, 16);
}
(() => {   // drag to rotate
  const cv = $("glBrain"); let dr = null;
  cv.addEventListener("mousedown", (e) => { dr = { x: e.clientX, y: e.clientY, az: B.az, el: B.el }; });
  window.addEventListener("mousemove", (e) => { if (!dr) return;
    B.az = dr.az + (e.clientX - dr.x) * 0.01; B.el = Math.max(-1.55, Math.min(1.55, dr.el + (e.clientY - dr.y) * 0.01)); drawBrain(); });
  window.addEventListener("mouseup", () => { dr = null; });
})();
window.addEventListener("resize", () => drawBrain());

// ---------------------------------------------------------------- misc
function clock(s) { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = (s % 60).toFixed(0).padStart(2, "0"); return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + x; }
// ---- patient name / ID (MRN) masked wherever the file name is shown: name parts found in the file's header
// -> first letter + ***, IDs and runs of 6+ digits -> XXX
function mask(str) {
  let t = String(str ?? "");
  const pii = (S.head && S.head.pii) || [];
  pii.slice().sort((a, b) => b.text.length - a.text.length).forEach(({ text, kind }) => {
    const re = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    t = t.replace(re, (m) => kind === "id" ? "XXX" : m[0] + "***");
  });
  return t.replace(/(^|[^A-Za-z0-9])(\d{6,})(?=$|[^A-Za-z0-9])/g, "$1XXX");      // (stand-alone numbers only)
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

// ---------------------------------------------------------------- side panel sections fold (as the desktop apps)
// folded by default; the browser remembers which ones you open
function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
const FOLD = (() => { try { return JSON.parse(store("hfo.fold") || "{}"); } catch (e) { return {}; } })();
document.querySelectorAll("#side .card > h3").forEach((h) => {
  const c = h.parentElement;
  if (c.id && c.id in FOLD) c.classList.toggle("closed", !!FOLD[c.id]);
  h.addEventListener("click", () => {
    c.classList.toggle("closed");
    if (c.id) { FOLD[c.id] = c.classList.contains("closed"); store("hfo.fold", JSON.stringify(FOLD)); }
  });
});
function detHead() {
  const lo = $("pLo").value, hi = $("pHi").value, th = $("pTh").value;
  $("detHead").textContent = lo && hi ? `${lo}-${hi} Hz, threshold ×${th}` : "";
}
["pLo", "pHi", "pTh"].forEach((id) => $(id).addEventListener("input", detHead));

// ---------------------------------------------------------------- quick tour (once, after the first recording)
const TOUR = [
  ["#navbar", "Move through the recording", "Scroll, use the arrows, or type a time. Change the window length and the rows here; &hellip; has the display gain and signal."],
  ['.rnd[data-k="filters"], #roundRow .rnd[data-k="more"]', "Filters", "Under <b>More</b> &rarr; <b>Filters</b>: the display filter of the traces (high/low-pass, notch), the line-noise notch of the data and the detection band, in one window."],
  ['.rnd[data-k="detect"]', "Detect, then Cluster", "Detect finds the events with the Detection settings; Cluster groups them by their features and shows where they are most prominent."],
  ["#side", "More options on the left", "Channels, montage and detection settings are folded here: click a title to open it. Hide the panel with &lsaquo;."],
];
let tourAt = -1;
function tourEnd() {
  tourAt = -1; ["tourRing", "tourCard"].forEach((id) => { const e = $(id); if (e) e.remove(); });
  store("hfo.tour", "done"); document.removeEventListener("keydown", tourKey, true);
}
function tourKey(e) {
  if (tourAt < 0) return;
  if (e.key === "Escape") { e.preventDefault(); tourEnd(); }
  else if (e.key === "ArrowRight" || e.key === "Enter") { e.preventDefault(); tourShow(tourAt + 1); }
  else if (e.key === "ArrowLeft") { e.preventDefault(); tourShow(Math.max(0, tourAt - 1)); }
}
function tourShow(i) {
  if (i >= TOUR.length) return tourEnd();
  let ring = $("tourRing"), card = $("tourCard");
  if (!ring) {
    ring = document.createElement("div"); ring.id = "tourRing"; document.body.appendChild(ring);
    card = document.createElement("div"); card.id = "tourCard"; card.setAttribute("role", "dialog"); document.body.appendChild(card);
    document.addEventListener("keydown", tourKey, true);
  }
  const [sel, title, text] = TOUR[i];
  const el = [...document.querySelectorAll(sel)].find((e) => e.offsetParent !== null);
  if (!el) return tourShow(i + 1);
  tourAt = i;
  const r = el.getBoundingClientRect(), pad = 6;
  Object.assign(ring.style, { left: r.left - pad + "px", top: r.top - pad + "px", width: r.width + 2 * pad + "px", height: r.height + 2 * pad + "px" });
  const last = i === TOUR.length - 1;
  card.innerHTML = `<h4>${title}</h4><div>${text}</div><div class="tfoot"><span class="dots">${i + 1} of ${TOUR.length}</span>` +
    (last ? "" : '<button id="tourSkip">Skip</button>') + (i ? '<button id="tourBack">Back</button>' : "") +
    `<button class="primary" id="tourNext">${last ? "Got it" : "Next"}</button></div>`;
  const W = innerWidth, H = innerHeight, cw = 300, ch = card.offsetHeight;
  let x, y;
  if (r.right + 16 + cw < W && r.height > H * 0.5) { x = r.right + 16; y = Math.min(H - ch - 12, Math.max(12, r.top + 40)); }
  else { x = Math.min(W - cw - 12, Math.max(12, r.left)); y = r.bottom + 14 + ch < H ? r.bottom + 14 : Math.max(12, r.top - ch - 14); }
  Object.assign(card.style, { left: x + "px", top: y + "px" });
  $("tourNext").onclick = () => tourShow(i + 1);
  if ($("tourSkip")) $("tourSkip").onclick = tourEnd;
  if ($("tourBack")) $("tourBack").onclick = () => tourShow(i - 1);
  $("tourNext").focus();
}
function tourStart() { if (S.info) tourShow(0); else toast("Open a recording first: the tour points at its controls."); }
function tourFirstTime() { if (store("hfo.tour") !== "done" && tourAt < 0) setTimeout(() => S.info && tourShow(0), 700); }
$("btnTour").onclick = tourStart;
window.addEventListener("resize", () => { if (tourAt >= 0) tourShow(tourAt); });

// ---------------------------------------------------------------- periodogram / spectrogram of channels
const SP = { chans: [], res: null };
function spRange() { return $("spRange").value === "all" ? [0, S.info.duration_s] : [S.t0, S.t0 + S.win]; }
async function openSpec(list) {
  hideMenu();
  SP.chans = list.slice(0, 64);
  $("spTitle").textContent = `Periodogram / spectrogram \u00b7 ${SP.chans.length === 1 ? S.info.channels[SP.chans[0]] : SP.chans.length + " channels"}`;
  $("specBox").classList.remove("hidden");
  await computeSpec();
}
async function computeSpec() {
  const m = $("spMethod").value;
  $("spWinW").style.display = m === "welch" || m === "spectrogram" ? "" : "none";
  $("spNwW").style.display = m === "multitaper" ? "" : "none";
  const [t0, t1] = spRange();
  try {
    SP.res = await task("Spectra", "spectra", { chans: SP.chans, t0, t1, method: m, win_s: +$("spWin").value || 1,
      overlap: +$("spOvl").value || 0, nw: +$("spNw").value || 3, fmax: +$("spFmax").value || 0 });
  } catch (e) { return fail(e); }
  drawSpec();
}
function drawSpec() {
  const r = SP.res; if (!r) return;
  const c = ctxOf("cvSpec"); if (!c) return;
  const { g, w, h } = c, L = 70, R = w - 20, T = 12, B = h - 34;
  const logf = $("spLog").checked, db = $("spDb").checked;
  // what was analysed: helps to tell a drawing problem from data without signal
  const dg = r.diag || {};
  const flat = dg.flat || [];
  let vr = "", mn = Infinity, mx = -Infinity;
  for (const row of (r.method === "spectrogram" ? r.S : r.P)) for (const v of row) {
    const d = r.method === "spectrogram" ? (v > -299 ? v : NaN) : (v > 0 ? 10 * Math.log10(v) : NaN);
    if (d < mn) mn = d; if (d > mx) mx = d; }
  if (mx >= mn) vr = ` · power ${Math.round(mn)} to ${Math.round(mx)} dB`;
  $("spDiag").innerHTML = `${r.names.length} channel${r.names.length === 1 ? "" : "s"} · ${(+r.t0).toFixed(2)}-${(+r.t1).toFixed(2)} s` +
    (dg.n ? ` · ${dg.n} samples at ${dg.fs} Hz` : "") + vr +
    (flat.length ? ` · <b style="color:#b42318">no signal (flat) in ${esc(flat.slice(0, 6).join(", "))}${flat.length > 6 ? " ..." : ""}</b>` : "");
  if (r.method === "spectrogram") {
    const n = r.names.length, ph = (B - T) / n;
    r.names.forEach((nm, k) => {
      const sv = r.S[k].filter(Number.isFinite).sort((a, b) => a - b);
      const pc = (q) => sv[Math.min(sv.length - 1, Math.max(0, Math.round(q * (sv.length - 1))))] ?? 0;
      const tf = { vals: r.S[k], rows: r.rows, cols: r.cols, f: r.f, t0: r.t[0], t1: r.t[r.t.length - 1], unit: "dB", log: logf, method: "stft", cmap: "jet",
                   lim: [pc(0.02), Math.max(pc(0.995), pc(0.02) + 1)] };      // (its own range, not the event maps' fixed one)
      heat(g, tf, L, T + k * ph + 2, R - L, ph - 6);
      g.fillStyle = "#475a6c"; g.font = "600 12px InterApp, sans-serif"; g.textAlign = "right"; g.fillText(nm, L - 8, T + k * ph + 14);
      g.font = "11px InterApp, sans-serif"; g.fillStyle = "#6a7f95";
      g.fillText(Math.round(r.f[r.f.length - 1]) + " Hz", L - 8, T + k * ph + 28); g.fillText("0", L - 8, T + (k + 1) * ph - 6);
    });
    axisX(g, L, R, B, r.t[0], r.t[r.t.length - 1]);
    return;
  }
  const keep = r.f.map((f) => !logf || f > 0);
  const F = r.f.filter((_, i) => keep[i]);
  const Y = r.P.map((row) => row.filter((_, i) => keep[i]).map((v) => db ? 10 * Math.log10(Math.max(v, 1e-30)) : v));
  let lo = Infinity, hi = -Infinity; Y.forEach((row) => row.forEach((v) => { if (v < lo) lo = v; if (v > hi) hi = v; }));
  if (!(hi > lo)) hi = lo + 1;
  const fx = (f) => logf ? L + (Math.log10(f) - Math.log10(F[0])) / (Math.log10(F[F.length - 1]) - Math.log10(F[0])) * (R - L)
                        : L + (f - F[0]) / (F[F.length - 1] - F[0]) * (R - L);
  const fy = (v) => B - (v - lo) / (hi - lo) * (B - T);
  g.strokeStyle = "#e1e6ec"; g.lineWidth = 1; g.strokeRect(L, T, R - L, B - T);
  g.fillStyle = "#6a7f95"; g.font = "11px InterApp, sans-serif"; g.textAlign = "center";
  const ticks = logf ? [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].filter((v) => v >= F[0] && v <= F[F.length - 1])
                     : Array.from({ length: 6 }, (_, i) => F[0] + i * (F[F.length - 1] - F[0]) / 5);
  ticks.forEach((v) => { g.fillText(String(Math.round(v)), fx(v), B + 14); });
  g.fillText("Frequency (Hz)", (L + R) / 2, B + 28);
  g.textAlign = "right"; [lo, (lo + hi) / 2, hi].forEach((v) => g.fillText(db ? v.toFixed(0) : v.toExponential(1), L - 6, fy(v) + 4));
  g.save(); g.translate(14, (T + B) / 2); g.rotate(-Math.PI / 2); g.textAlign = "center"; g.fillText(db ? "Power (dB)" : "Power", 0, 0); g.restore();
  Y.forEach((row, k) => {
    g.strokeStyle = COLORS[k % COLORS.length]; g.lineWidth = 1.2; g.beginPath();
    row.forEach((v, i) => { const x = fx(F[i]), y = fy(v); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  });
  g.textAlign = "left"; g.font = "12px InterApp, sans-serif";
  r.names.slice(0, 16).forEach((nm, k) => { g.fillStyle = COLORS[k % COLORS.length]; g.fillRect(R - 150, T + 8 + k * 16, 10, 3); g.fillStyle = "#475a6c"; g.fillText(nm, R - 134, T + 12 + k * 16); });
}
function heat(g, tf, x, y, w, h) {            // a TF / spectrogram image into a rectangle (row 0 = lowest frequency)
  const lim = tf.lim || tfLimits(tf), cm = lut(tf.cmap || (S.tfd ? S.tfd.cmap : "jet"));
  const img = g.createImageData(tf.cols, tf.rows);
  for (let r = 0; r < tf.rows; r++) for (let c2 = 0; c2 < tf.cols; c2++) {
    const v = tf.vals[r * tf.cols + c2], q0 = Math.round((v - lim[0]) / (lim[1] - lim[0]) * 255), q = Number.isFinite(q0) ? Math.max(0, Math.min(255, q0)) : 0;
    const o = ((tf.rows - 1 - r) * tf.cols + c2) * 4; img.data[o] = cm[q][0]; img.data[o + 1] = cm[q][1]; img.data[o + 2] = cm[q][2]; img.data[o + 3] = 255;
  }
  const off = document.createElement("canvas"); off.width = tf.cols; off.height = tf.rows; off.getContext("2d").putImageData(img, 0, 0);
  g.imageSmoothingEnabled = true; g.drawImage(off, x, y, w, h);
}
["spMethod", "spWin", "spOvl", "spNw", "spRange", "spFmax"].forEach((id) => ($(id).onchange = computeSpec));
["spDb", "spLog"].forEach((id) => ($(id).onchange = drawSpec));
$("spClose").onclick = () => $("specBox").classList.add("hidden");
function download(name, data) {        // data: bytes (Uint8Array) or base64 text; saved as a real file (Safari
  let bytes = data;                     // drops large "data:" links without a word)
  if (typeof data === "string") { const s = atob(data); bytes = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i); }
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a"); a.href = url; a.download = name; a.style.display = "none";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast(`Saved ${name} (${bytes.length > 1048576 ? (bytes.length / 1048576).toFixed(1) + " MB" : Math.ceil(bytes.length / 1024) + " KB"}) to your Downloads folder.`);
}
$("spMat").onclick = async () => { if (!SP.res) return; try { download("spectra.mat", await py("mat_file", { name: "Spectra", data: SP.res })); } catch (e) { fail(e); } };

// ---------------------------------------------------------------- time-frequency maps of several channels
const TM = { chans: [], res: null };
async function openTfm(list) {
  hideMenu();
  TM.chans = list.slice(0, 32);
  $("tfmTitle").textContent = `Time-frequency maps \u00b7 ${TM.chans.length === 1 ? S.info.channels[TM.chans[0]] : TM.chans.length + " channels"} \u00b7 ${S.t0.toFixed(1)} - ${(S.t0 + S.win).toFixed(1)} s`;
  $("tfmBox").classList.remove("hidden");
  try { TM.res = await task("Time-frequency maps", "tf_channels", { chans: TM.chans, t0: S.t0, t1: S.t0 + S.win, opts: tfOpts(+$("tfmFmax").value || 200) }); }
  catch (e) { return fail(e); }
  drawTfm();
}
function drawTfm() {
  const r = TM.res; if (!r) return;
  const wrap = $("tfmWrap"), n = r.maps.length, ph = Math.max(150, (wrap.clientHeight - 30) / n);
  const cv = $("cvTfm"); cv.style.position = "relative"; cv.style.height = (ph * n + 30) + "px";
  const c = ctxOf("cvTfm"); if (!c) return;
  const { g, w } = c, L = 90, R = w - 16;
  r.maps.forEach((m, k) => {
    const y = 6 + k * ph;
    heat(g, m, L, y, R - L, ph - 14);
    g.fillStyle = "#475a6c"; g.font = "600 12px InterApp, sans-serif"; g.textAlign = "right"; g.fillText(m.name, L - 8, y + 14);
    g.font = "11px InterApp, sans-serif"; g.fillStyle = "#6a7f95";
    g.fillText(Math.round(m.f[m.f.length - 1]) + " Hz", L - 8, y + 30); g.fillText(Math.round(m.f[0]) + " Hz", L - 8, y + ph - 16);
  });
  axisX(g, L, R, 6 + n * ph, r.t0, r.t1);
}
$("tfmFmax").onchange = () => openTfm(TM.chans);
$("tfmClose").onclick = () => $("tfmBox").classList.add("hidden");
$("tfmMat").onclick = async () => { if (!TM.res) return; try { download("tf_maps.mat", await py("mat_file", { name: "TF_maps", data: TM.res })); } catch (e) { fail(e); } };

// ---------------------------------------------------------------- filters window (as the desktop Filters dialog)
function openFilters() {
  if (!S.info) return;
  $("fHp").value = $("vHp").value || 0; $("fLp").value = $("vLp").value || 0; $("fVn").value = $("vNotch").value || "0";
  $("fNotch").value = $("notch").value || "0";
  $("fLo").value = $("pLo").value; $("fHi").value = $("pHi").value;
  $("fltMsg").textContent = ""; $("fltBox").classList.remove("hidden"); $("fHp").focus();
}
function closeFilters() { $("fltBox").classList.add("hidden"); }
document.querySelectorAll("#fltBox .pre").forEach((b) => (b.onclick = () => {
  const [h, l] = b.dataset.p.split(","); $("fHp").value = h; $("fLp").value = l; }));
$("fltX").onclick = closeFilters; $("fltCancel").onclick = closeFilters;
$("fltBox").addEventListener("mousedown", (e) => { if (e.target.id === "fltBox") closeFilters(); });
$("fltBox").addEventListener("keydown", (e) => { if (e.key === "Escape") closeFilters(); if (e.key === "Enter") $("fltApply").click(); });
$("fltApply").onclick = async () => {
  const hp = +$("fHp").value || 0, lp = +$("fLp").value || 0, lo = +$("fLo").value, hi = +$("fHi").value;
  const nyq = S.info && S.info.fs ? S.info.fs / 2 : Infinity;
  const msg = (t) => ($("fltMsg").innerHTML = `<span style="color:#b42318">${esc(t)}</span>`);
  if (hp && lp && hp >= lp) return msg("The display high-pass must be below the low-pass.");
  if (!(lo > 0 && hi > lo)) return msg("The low cut-off of the detection band must be below the high one.");
  if (hi >= nyq) return msg(`The detection band must stay below ${Math.floor(nyq)} Hz (half the sampling rate).`);
  const notchChanged = $("fNotch").value !== ($("notch").value || "0");
  const bandChanged = lo !== +$("pLo").value || hi !== +$("pHi").value;
  if (notchChanged && S.ev && !confirm("Changing the line-noise notch reloads the channels: the detections are cleared. Go on?")) return;
  closeFilters();
  $("vHp").value = hp; $("vLp").value = lp; $("vNotch").value = $("fVn").value;
  try {
    if (notchChanged) { $("notch").value = $("fNotch").value; await loadChannels(); }
    $("pLo").value = lo; $("pHi").value = hi; detHead();
    if (bandChanged || notchChanged) await py("set_params", { d: { filter_low: lo, filter_high: hi } });
    if (bandChanged && S.ev) toast("Detection band changed: press Detect to find the events in the new band.");
    drawSignal();
  } catch (e) { fail(e); }
};

// ---------------------------------------------------------------- one-click round buttons (as the desktop apps)
const RICON = {"open": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M8 3h12l6 6v18a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z\" /><path d=\"M20 3v6h6Z\" fill=\"currentColor\" stroke=\"none\" /><path d=\"M9.5 16h3l2-4 3 8 2-4h3M10 24h12\" /></svg>", "filters": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"5\" width=\"26\" height=\"22\" rx=\"4\"/><path d=\"M7 20h3q2 0 3-5l1-5h4l1 5q1 5 3 5h3\" /><rect x=\"3\" y=\"23\" width=\"26\" height=\"4\" rx=\"1.5\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"8\" cy=\"9\" r=\"1.35\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"24\" cy=\"9\" r=\"1.35\" fill=\"currentColor\" stroke=\"none\"/></svg>", "detect": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"9\" width=\"26\" height=\"17\" rx=\"4\"/><path d=\"M6 18h3l2-4 2 8 2-10 2 11 2-9 2 4h5\" /><path d=\"M12 3h8l-4 6Z\" fill=\"currentColor\" stroke=\"none\" /><path d=\"M16 3V2\" /></svg>", "cluster": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M5 4v23h23\"/><path d=\"M3 7l2-3 2 3M25 25l3 2-3 2\"/><circle cx=\"11\" cy=\"20\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"14\" cy=\"22\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"12.5\" cy=\"17\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"15.5\" cy=\"18.5\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"20\" cy=\"9\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"23\" cy=\"11\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"21.5\" cy=\"13.5\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"24.5\" cy=\"7.5\" r=\"1.6\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"22\" cy=\"20\" r=\"1.6\"/><circle cx=\"25\" cy=\"18\" r=\"1.6\"/></svg>", "export": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M8 3h12l6 6v5M20 3v6h6M21 29H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2\" /><path d=\"M10 12h7m-7 5h5\" /><path d=\"M16 23h12\" stroke-width=\"3\" /><path d=\"M23 17l7 6-7 6Z\" fill=\"currentColor\" stroke=\"none\" /></svg>", "lab": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"5\" width=\"26\" height=\"22\" rx=\"5\"/><rect x=\"6.5\" y=\"8.5\" width=\"19\" height=\"12\" rx=\"2\"/><path d=\"M10 14.5h3l2-4 3 8 2-4h2\" /><circle cx=\"8.5\" cy=\"24\" r=\"1.35\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"12.5\" cy=\"24\" r=\"1.35\" fill=\"currentColor\" stroke=\"none\"/><path d=\"M20 24h5\" /></svg>", "rec": "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 32 32\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"5\" width=\"26\" height=\"22\" rx=\"4\"/><rect x=\"3\" y=\"5\" width=\"26\" height=\"4\" rx=\"2\" fill=\"currentColor\" stroke=\"none\"/><path d=\"M8 13h3l2-2 3 4 2-2h6M8 18h2l3 2 3-5 3 3h5M8 23h4l2-2 3 3 2-1h5\" /><circle cx=\"6\" cy=\"13\" r=\"0.9\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"6\" cy=\"18\" r=\"0.9\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"6\" cy=\"23\" r=\"0.9\" fill=\"currentColor\" stroke=\"none\"/></svg>"};
const FREQUENT = ["detect", "cluster", "export"];
const ROUND = [
  ["open", "Open", "Open another recording", () => { if (S.ev && !confirm("Open another recording? Detections and clusters not exported are lost.")) return; $("file").click(); }, () => true],
  ["filters", "Filters", "Filters: display filter, line-noise notch and detection band", () => openFilters(), () => !!S.info],
  ["detect", "Detect", "Detect events now, with the settings of the Detection section", () => $("btnDetect").click(), () => !!S.info],
  ["cluster", "Cluster", "Features and clusters of the detected events", () => { showTab("clusters"); $("btnCluster").click(); }, () => !!(S.ev && S.ev.n)],
  ["export", "Export", "Export: the events, or the recording as a MATLAB file", (el) => exportMenu(el), () => !!S.info],
  ["lab", "Lab", "Rhythm Lab: pipelines as blocks - desktop only", () => $("lockCard").classList.remove("hidden"), () => false, true],
];
const RCLOSE = '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3h12l6 6v18a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M12 15 L20 23 M20 15 L12 23"/></svg>';
function rndHtml(k, lab, tip, desk, extra = "") {
  return `<button class="rnd${desk ? " desk" : ""}${extra}" data-k="${k}" title="${esc(tip)}"><span class="ri">${k === "more" ? "&bull;&bull;&bull;" : k === "close" ? RCLOSE : RICON[k]}</span><span class="rl">${lab}</span></button>`;
}
function runRound(k, el) {
  if (k === "close") { closePops(); return $("btnClose").click(); }
  const r = ROUND.find((x) => x[0] === k); if (!r) return;
  if (!r[4]() && !r[5]) return toast(r[2].split(" - ")[0] + ": not available yet - " + (S.info ? "detect events first." : "open a recording first."));
  if (k !== "export") closePops();
  r[3](el);
}
function buildRound() {
  const box = $("roundRow"); if (!box) return;
  box.innerHTML = ROUND.filter((r) => FREQUENT.includes(r[0])).map(([k, lab, tip, , , desk]) => rndHtml(k, lab, tip, desk)).join("") +
    rndHtml("more", "More", "All the actions", false, " more");
  const strip = $("roundStrip");
  strip.innerHTML = ROUND.map(([k, lab, tip, , , desk]) => rndHtml(k, lab, tip, desk)).join("") +
    rndHtml("close", "Close", "Close this recording", false) + `<button class="x" title="Close">&#10005;</button>`;
  [box, strip].forEach((el) => el.querySelectorAll(".rnd").forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    if (b.dataset.k === "more") return openStrip(b);
    runRound(b.dataset.k, b);
  })));
  strip.querySelector(".x").onclick = () => strip.classList.add("hidden");
  $("recAvatar").innerHTML = RICON.rec;
  buildFloat();
  syncRound();
}
function syncTabs() {          // tabs with nothing in them yet: a plain grey page with a light note (no axes, no controls)
  const has = !!(S.ev && S.ev.n), hasCl = !!S.cl;
  const set = (id, text) => {
    const pane = $(id); let e = pane.querySelector(":scope > .empty");
    if (!e) { e = document.createElement("div"); e.className = "empty"; pane.appendChild(e); }
    e.textContent = text || ""; pane.classList.toggle("isempty", !!text);
  };
  set("tab-events", has ? null : "Detected events will show here.\nRun Detect first.");
  set("tab-clusters", hasCl ? null : has ? "Clusters will show here.\nRun Cluster first." : "Clusters will show here.\nRun Detect, then Cluster.");
}
function syncRound() {
  syncTabs();
  document.querySelectorAll("#roundRow .rnd, #roundStrip .rnd, #floatbar button[data-k]").forEach((b) => {
    const r = ROUND.find((x) => x[0] === b.dataset.k);
    if (r) b.classList.toggle("off", !r[4]());
    if (b.dataset.k === "close") b.classList.toggle("off", !S.head);
  });
}
function closePops(except) { ["navPop", "jumpPop", "roundStrip", "exportPop"].forEach((id) => { if (id !== except) $(id).classList.add("hidden"); }); }
function placePop(pop, anchor, dx = 0, dy = 0) {
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : anchor;
  pop.style.position = "fixed"; pop.style.left = Math.min(r.left + dx, innerWidth - pop.offsetWidth - 8) + "px"; pop.style.top = (r.top + dy) + "px";
}
function openStrip(b) {
  closePops("roundStrip"); const st = $("roundStrip"); st.classList.remove("hidden"); syncRound(); placePop(st, b, -10, -10);
}
function exportMenu(anchor) {
  const ar = anchor.getBoundingClientRect();          // (before the strip it may sit in closes)
  const pop = $("exportPop"), hasEv = !!(S.ev && S.ev.n), hasRec = !!S.info;
  const off = hasRec ? "" : " off";
  pop.innerHTML = `<div class="pitem${hasEv ? "" : " off"}" data-x="csv">Events table (.csv)</div><hr>` +
    `<div class="pitem${off}" data-x="win0">The window shown (.mat)</div>` +
    `<div class="pitem${off}" data-x="win1">The window shown, band-passed (.mat)</div><hr>` +
    `<div class="pitem${off}" data-x="all0">Whole recording, current montage (.mat)</div>` +
    `<div class="pitem${off}" data-x="all1">Whole recording, band-passed (.mat)</div>`;
  pop.querySelectorAll(".pitem").forEach((it) => (it.onclick = async () => {
    if (it.classList.contains("off")) return;
    closePops();
    const x = it.dataset.x;
    if (x === "csv") return $("btnCsv").click();
    const filt = x.endsWith("1"), win = x.startsWith("win");
    const args = { chans: visibleChans(), filtered: filt };
    if (win) { args.t0 = S.t0; args.t1 = S.t0 + S.win; }
    try {
      const r = await task("Writing the MATLAB file", "recording_mat", args);
      const base = mask(S.head.name).replace(/\.[^.]+$/, "");
      download(base + (win ? `_${Math.round(S.t0)}-${Math.round(S.t0 + S.win)}s` : "") + (filt ? "_bandpassed" : "_montage") + ".mat", r.bin);
    } catch (e) { fail(e); }
  }));
  closePops("exportPop"); pop.classList.remove("hidden"); placePop(pop, ar, 0, ar.height + 6);
}
// ---- the file name folds the details
$("nameRow").onclick = () => { $("nameRow").classList.toggle("closed"); $("recInfo").classList.toggle("hidden"); };
// ---- left panel: hide / show; hidden, the actions float in a vertical bar
function setPanel(on) {
  $("app").classList.toggle("nopanel", !on);
  $("floatbar").classList.toggle("hidden", on || !S.head);
  setTimeout(() => {                                  // just below the navigation bar
    const nb = $("navbar").getBoundingClientRect();
    $("floatbar").style.top = Math.max(60, nb.bottom + 10) + "px";
    fitNav(); redraw();
  }, 40);
}
$("panelHide").onclick = () => setPanel(false);
function buildFloat() {
  const fb = $("floatbar");
  fb.innerHTML = `<button data-f="show" title="Show the left panel">&raquo;<span class="nm">Show the panel</span></button>` +
    ROUND.map(([k, lab, tip]) => `<button data-k="${k}" title="${esc(tip)}">${RICON[k]}<span class="nm">${lab}</span></button>`).join("") +
    `<button data-f="wide" title="Show the names">&rsaquo;<span class="nm">Hide the names</span></button>`;
  fb.querySelectorAll("button").forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    if (b.dataset.f === "show") return setPanel(true);
    if (b.dataset.f === "wide") { fb.classList.toggle("wide"); b.firstChild.textContent = fb.classList.contains("wide") ? "\u2039" : "\u203a"; return; }
    runRound(b.dataset.k, b);
  }));
}
// ---- navigation bar: quarter-window steps, Jump to (events / a time), '...', and what does not fit goes there
$("tStepB").onclick = () => page(-0.25); $("tStepF").onclick = () => page(0.25);
function jumpEvent(dir) {
  if (!S.ev || !S.ev.n) return toast("No events yet - detect events first.");
  const mid = S.t0 + S.win / 2, ts = [...S.ev.times].sort((a, b) => a - b);
  const t = dir > 0 ? ts.find((x) => x > mid + 1e-3) : [...ts].reverse().find((x) => x < mid - 1e-3);
  if (t == null) return toast(dir > 0 ? "No later event." : "No earlier event.");
  S.t0 = Math.max(0, t - S.win / 2); drawSignal();
}
$("jPrev").onclick = () => jumpEvent(-1); $("jNext").onclick = () => jumpEvent(1);
$("jumpBtn").onclick = (e) => { e.stopPropagation(); const p = $("jumpPop"); const was = !p.classList.contains("hidden"); closePops(); if (was) return;
  p.classList.remove("hidden"); placePop(p, $("jumpBtn"), 0, 30); $("jTime").focus(); };
$("jTime").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  const v = $("jTime").value.trim(); if (!v) return;
  const parts = v.split(":").map(Number); if (parts.some(isNaN)) return toast("Type seconds (e.g. 125) or h:mm:ss.");
  const sec = parts.reduce((a, x) => a * 60 + x, 0);
  closePops(); $("jTime").value = ""; S.t0 = Math.max(0, sec); drawSignal(); showTab("signal");
});
$("navMore").onclick = (e) => { e.stopPropagation(); const p = $("navPop"); const was = !p.classList.contains("hidden"); closePops(); if (!was) p.classList.remove("hidden"); };
["navPop", "jumpPop", "roundStrip", "exportPop", "floatbar"].forEach((id) => $(id).addEventListener("mousedown", (e) => e.stopPropagation()));
window.addEventListener("mousedown", () => closePops());
const NAV_ORDER = ["sel", "ch", "rows", "win", "jump"];        // the first to go into '...'
function fitNav() {
  const bar = $("navbar"), ov = $("navOverflow"), spacer = bar.querySelector(".grow");
  [...ov.children].reverse().forEach((g) => bar.insertBefore(g, g.dataset.k === "sel" ? $("navMore") : spacer));
  const order = ["nav", "jump", "win", "rows", "ch"];
  order.forEach((k) => { const g = bar.querySelector(`.ng[data-k="${k}"]`); if (g) bar.insertBefore(g, spacer); });
  for (const k of NAV_ORDER) {
    if (bar.scrollWidth <= bar.clientWidth + 1) break;
    const g = bar.querySelector(`.ng[data-k="${k}"]`); if (g) ov.insertBefore(g, ov.firstChild);
  }
}
window.addEventListener("resize", () => { clearTimeout(fitNav.t); fitNav.t = setTimeout(fitNav, 60); });
buildRound();
setTimeout(fitNav, 0);
