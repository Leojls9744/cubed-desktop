// Company Google Drive links (cubed://drive/...). Every path in a link comes
// from a web page, so it is untrusted: it is resolved inside the Drive
// folder, checked against short lists of extensions, and never executed.
const path = require("node:path");
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");

// Opened in CUBED / opened in Windows' own app for the file.
const OPEN_EXTS = new Set("pdf tif tiff png jpg jpeg docx xlsx csv pptx".split(" "));
const DEFAULT_EXTS = new Set("tbc vce job jxl rw5 txt las laz e57 rcp kml kmz xml dwg dxf".split(" "));
const ext = (file) => path.extname(file).slice(1).toLowerCase();

/** The setting shared with CAD Protocol desktop: %APPDATA%\UnifyField\drive.json. */
const settingsFile = (appData) => path.join(appData, "UnifyField", "drive.json");

async function readSettings(appData) {
  try {
    const data = JSON.parse(await fs.readFile(settingsFile(appData), "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}
/** Keeps whatever else CAD Protocol keeps in the file. */
async function writeFolder(appData, folder) {
  const data = await readSettings(appData);
  data.driveFolder = folder;
  await fs.mkdir(path.dirname(settingsFile(appData)), { recursive: true });
  await fs.writeFile(settingsFile(appData), `${JSON.stringify(data, null, 2)}\n`);
}
async function readFolder(appData) {
  const folder = (await readSettings(appData)).driveFolder;
  return typeof folder === "string" && folder && existsSync(folder) ? folder : "";
}

/**
 * A link path (forward slashes, URL-encoded, relative to the Drive folder) to
 * a path inside it. Returns { parts } or { error }. Absolute paths, drive
 * letters, UNC paths and ".." are refused here; where the result really ends
 * up (shortcuts, junctions) is checked by inside().
 */
function parse(raw) {
  if (typeof raw !== "string" || raw === "" || raw.length > 600) return { error: "That link has no file." };
  let text;
  try {
    text = decodeURIComponent(raw);
  } catch {
    return { error: "That link is not valid." };
  }
  if (/[\u0000-\u001f]/.test(text) || text.includes("\\") || text.startsWith("/") || text.startsWith("~"))
    return { error: "That path is not allowed." };
  const parts = text.split("/").filter((part, i, all) => part !== "" || i === all.length - 1);
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  for (const part of parts) {
    if (part === "." || part === ".." || /[:*?"<>|]/.test(part) || /[. ]$/.test(part))
      return { error: "That path is not allowed." };
  }
  return parts.length ? { parts } : { error: "That link has no file." };
}

/** True when `target` (after following links) is inside `root`. */
async function inside(root, target) {
  try {
    const real = await fs.realpath(root);
    // The nearest part that exists decides (the rest cannot be a link yet).
    let at = target;
    while (!existsSync(at)) {
      const up = path.dirname(at);
      if (up === at) return false;
      at = up;
    }
    const here = await fs.realpath(at);
    const rel = path.relative(real, here);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

/** { file } or { error }: the real path of a link's file, inside the Drive folder. */
async function resolve(root, raw) {
  const made = parse(raw);
  if (made.error) return made;
  const file = path.join(root, ...made.parts);
  if (!(await inside(root, file))) return { error: "That path is not allowed." };
  return { file, parts: made.parts };
}

/** The nearest folder that exists, for "Open folder". */
function nearest(root, file) {
  let at = path.dirname(file);
  while (at.length > root.length && !existsSync(at)) at = path.dirname(at);
  return existsSync(at) ? at : root;
}

// ---- Finding a job's files ---------------------------------------------------
const SKIP = (name) =>
  name.startsWith(".") || name.startsWith("~$") || /^(desktop\.ini|thumbs\.db)$/i.test(name) || /\.(tmp|crdownload|gdoc|gsheet|gslides|gshortcut|lnk|url)$/i.test(name);

const DOC_LABELS = [
  [/grant\s*deed|deed|quitclaim/i, "Deed"],
  [/tract/i, "Tract map"],
  [/parcel|(^|[^a-z])pm([^a-z]|$)/i, "Parcel map"],
  [/record\s*of\s*survey|(^|[^a-z])(ros?|rs)([^a-z]|$)/i, "Record of survey"],
  [/title|prelim/i, "Title report"],
  [/map/i, "Map"],
];
const CAD_LABELS = [
  [/topo/i, "Topo"],
  [/construction|staking/i, "Construction"],
  [/alta/i, "ALTA"],
  [/boundary/i, "Boundary"],
];
const IMAGE_EXTS = new Set("pdf tif tiff png jpg jpeg".split(" "));
const CAD_EXTS = new Set("dwg dxf tbc".split(" "));

function labelOf(name) {
  const e = ext(name);
  const table = IMAGE_EXTS.has(e) ? DOC_LABELS : CAD_EXTS.has(e) ? CAD_LABELS : null;
  const stem = path.basename(name, path.extname(name));
  return table ? (table.find(([re]) => re.test(stem)) || [])[1] || "" : "";
}

/** The job's folder: a folder whose name starts with the job number, up to 2 levels under the Jobs folder. */
async function findJobFolder(jobs, job) {
  const want = job.toLowerCase();
  const kids = async (dir) => {
    try {
      return (await fs.readdir(dir, { withFileTypes: true })).filter((d) => d.isDirectory() && !SKIP(d.name));
    } catch {
      return [];
    }
  };
  const first = await kids(jobs);
  const hit = first.find((d) => d.name.toLowerCase().startsWith(want));
  if (hit) return path.join(jobs, hit.name);
  for (const d of first) {
    const sub = (await kids(path.join(jobs, d.name))).find((s) => s.name.toLowerCase().startsWith(want));
    if (sub) return path.join(jobs, d.name, sub.name);
  }
  return "";
}

/** Walk a folder (6 levels, 5,000 entries) and pick the files worth linking. */
async function scan(root, folder) {
  const found = [];
  let seen = 0;
  const walk = async (dir, depth) => {
    if (depth > 6 || seen >= 5000) return;
    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (seen++ >= 5000) return;
      if (SKIP(d.name) || d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) await walk(full, depth + 1);
      else if (d.isFile()) {
        const label = labelOf(d.name);
        if (!label) continue;
        let mtime = 0;
        try {
          mtime = (await fs.stat(full)).mtimeMs;
        } catch {
          // Still listed.
        }
        found.push({ path: path.relative(root, full).split(path.sep).join("/"), label, mtime });
      }
    }
  };
  await walk(folder, 0);
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, 50).map(({ path: p, label }) => ({ path: p, label }));
}

const rel = (root, dir) => path.relative(root, dir).split(path.sep).join("/");

module.exports = { OPEN_EXTS, DEFAULT_EXTS, ext, readFolder, writeFolder, parse, inside, resolve, nearest, findJobFolder, scan, labelOf, rel };
