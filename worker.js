// HFO Viewer Lite (web) - analysis worker: Python (Pyodide) runs here, off the page's thread.
// The recording is mounted read-only from the user's disk (WORKERFS): it never leaves the browser.
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.26.4/full/";
self.postMessage({ type: "status", text: "Downloading Python from cdn.jsdelivr.net..." });
let loadError = null;
try {
  importScripts(PYODIDE + "pyodide.js");
} catch (e) {
  loadError = "Could not download Python (Pyodide) from cdn.jsdelivr.net - check the internet connection, " +
              "or a network / browser setting that blocks that site. (" + (e && e.message || e) + ")";
}

let py = null;
const post = (m) => self.postMessage(m);

async function boot() {
  if (loadError) throw new Error(loadError);
  post({ type: "status", text: "Loading Python (first time: about 30 MB)...", pct: 5 });
  py = await loadPyodide({ indexURL: PYODIDE });
  post({ type: "status", text: "Loading numpy / scipy...", pct: 35 });
  await py.loadPackage(["numpy", "scipy"]);
  post({ type: "status", text: "Loading HFO Viewer...", pct: 80 });
  const zip = await (await fetch("hfo_core.zip", { cache: "no-cache" })).arrayBuffer();
  py.unpackArchive(zip, "zip", { extractDir: "/lib/hfo" });
  py.runPython(`
import sys, json
sys.path.insert(0, "/lib/hfo")
from hfoviewer import web, __lite_version__
`);
  py.FS.mkdir("/data");
  const chk = JSON.parse(py.runPython("json.dumps(web.selfcheck())"));
  post({ type: "ready", version: py.globals.get("__lite_version__"), check: chk });
}
const booting = boot().then(() => true, (e) => { post({ type: "fatal", error: String(e && e.message || e) }); return false; });

function call(fn, args, id) {
  // args: JSON; result comes back as JSON text (plain lists / dicts)
  py.globals.set("_args", JSON.stringify(args || {}));
  py.globals.set("_progress", (v, msg) => post({ type: "progress", id, pct: v, text: msg || "" }));
  const out = py.runPython(`
_a = json.loads(_args)
_p = lambda v, msg=None: _progress(float(v), msg or "")
_f = getattr(web, "${fn}")
import inspect
if "progress" in inspect.signature(_f).parameters:
    _a["progress"] = _p
_r = _f(**_a)
_r if isinstance(_r, str) else json.dumps(_r)
`);
  return out;
}

const API = ["open_file", "load", "info", "get_params", "set_params", "trace", "detect", "summary",
             "event", "segment", "selfcheck", "brain_load", "recordings", "set_info", "cluster", "clusters", "events_csv", "close",
             "set_current", "spectra", "tf_channels", "mat_file", "recording_mat"];
let mounted = false;
function rmrf(p) {
  let st; try { st = py.FS.stat(p); } catch (e) { return; }
  if (py.FS.isDir(st.mode)) {
    for (const n of py.FS.readdir(p)) if (n !== "." && n !== "..") rmrf(p + "/" + n);
    py.FS.rmdir(p);
  } else py.FS.unlink(p);
}
self.onmessage = async (ev) => {
  const { id, fn, args, file } = ev.data;
  if (!(await booting)) { post({ type: "error", id, error: "The analysis engine did not start (see the message on the page)." }); return; }
  try {
    if (!API.includes(fn)) throw new Error("Unknown call " + fn);
    if (ev.data.brainFiles) {                    // electrodes / surfaces: copied into memory (small files)
      rmrf("/brain");
      for (const { file, rel } of ev.data.brainFiles) {
        const path = "/brain/" + rel;
        py.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")));
        py.FS.writeFile(path, new Uint8Array(await file.arrayBuffer()));
      }
      args.path = "/brain/" + args.path;
      if (args.surface) args.surface = "/brain/" + args.surface;
    }
    const files = ev.data.files || (file ? [file] : null);
    if (files) {                                  // the recording (and its side files): read in place
      if (mounted) { py.FS.unmount("/data"); mounted = false; }
      const seen = new Map();                     // (a folder: one flat directory; same names: the last)
      for (const f of files) seen.set(f.name, f);
      py.FS.mount(py.FS.filesystems.WORKERFS, { files: [...seen.values()] }, "/data");
      mounted = true;
      if (file) args.path = "/data/" + file.name;
    }
    if (args.path && !String(args.path).startsWith("/")) args.path = "/data/" + args.path;
    let out;
    try { out = call(fn, args, id); }
    catch (e) {                                   // MATLAB v7.3 / HDF5 files: h5py, loaded when first needed
      if (!/h5py/.test(String(e && e.message || e))) throw e;
      post({ type: "progress", id, pct: 5, text: "Loading the HDF5 reader (first time)..." });
      await py.loadPackage(["h5py"]);
      out = call(fn, args, id);
    }
    if (typeof out === "string" && out.startsWith('{"__file__"')) {     // a file made by Python: sent as bytes
      const info = JSON.parse(out);
      const bin = py.FS.readFile(info.__file__);
      try { py.FS.unlink(info.__file__); } catch (e) { /* (left in memory) */ }
      self.postMessage({ type: "result", id, json: out, bin }, [bin.buffer]);
      return;
    }
    post({ type: "result", id, json: out });
  } catch (e) {
    let msg = String(e && e.message || e);
    const m = msg.match(/(\w+Error: [^\n]+)\s*$/);       // the Python error line ...
    const at = [...msg.matchAll(/File "[^"]*?([\w]+\.py)", line (\d+), in (\w+)/g)].pop();   // ... and where
    post({ type: "error", id, error: (m ? m[1] : msg) + (at ? `  (${at[1]} line ${at[2]}, ${at[3]})` : "") });
  }
};
