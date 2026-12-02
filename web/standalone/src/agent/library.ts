import { CDN_LIBS_MANIFEST_URL } from "@/lib/config";
import { cdnLibsSource } from "@/wasm/libs/cdn-source";
import type { LibsSource } from "@/wasm/libs/source";

/**
 * The agent's view of the published KiCad libraries (the same CDN snapshot the
 * editors' choosers use, see scripts/deploy/publish-libs.ts): search by name,
 * read a part's pins or pads, and turn a part into the s-expressions an edit needs.
 *
 * Bodies come through cdnLibsSource, so a library downloads once and is then
 * served from IndexedDB. Searching only needs the small per-library manifests
 * (symbols) or the one footprint index file (footprints).
 */

type Kind = "symbol" | "footprint";
interface TopManifest { tag: string; libs: { id: string; name: string; kind: Kind; description?: string | null }[] }

const baseDir = CDN_LIBS_MANIFEST_URL ? CDN_LIBS_MANIFEST_URL.replace(/\/[^/]*$/, "") : null;
let source: LibsSource | null = null;
let topP: Promise<TopManifest> | null = null;
let fpIndexP: Promise<Record<string, [string, number][]>> | null = null;
const symNames = new Map<string, Promise<string[]>>();
const symbolDefs = new Map<string, string>(); // "Lib:Name" → (symbol "Lib:Name" …) for lib_symbols

export const libraryAvailable = () => !!baseDir;

function src(): LibsSource {
  if (!CDN_LIBS_MANIFEST_URL) throw new Error("No KiCad libraries are published on this site.");
  return (source ??= cdnLibsSource(CDN_LIBS_MANIFEST_URL));
}

async function getJSON<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Library fetch failed (${r.status})`);
  return (await r.json()) as T;
}

const top = () =>
  (topP ??= getJSON<TopManifest>(CDN_LIBS_MANIFEST_URL!).catch((e) => {
    topP = null;
    throw e;
  }));

const fpIndex = () =>
  (fpIndexP ??= getJSON<{ libs: Record<string, [string, number][]> }>(`${baseDir}/fp-index.json`)
    .then((j) => j.libs)
    .catch((e) => {
      fpIndexP = null;
      throw e;
    }));

function namesInLib(libId: string): Promise<string[]> {
  let p = symNames.get(libId);
  if (!p) {
    p = getJSON<{ entries: Record<string, unknown> }>(`${baseDir}/${encodeURIComponent(libId)}/manifest`)
      .then((m) => Object.keys(m.entries).filter((k) => k.startsWith("symbol/")).map((k) => k.slice(7)))
      .catch(() => {
        symNames.delete(libId);
        return [];
      });
    symNames.set(libId, p);
  }
  return p;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]!);
      }
    }),
  );
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();

/** Rank `Lib:Name` ids against the query's words; every word must appear somewhere. */
function rank(ids: string[], query: string, limit: number) {
  const words = norm(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const scored: { id: string; score: number }[] = [];
  for (const id of ids) {
    const [lib = "", name = ""] = id.split(":");
    const n = norm(name), l = norm(lib), whole = `${l} ${n}`;
    if (!words.every((w) => whole.includes(w))) continue;
    let score = 0;
    for (const w of words) {
      if (n === w) score += 10;
      else if (n.startsWith(w)) score += 5;
      else if (n.includes(w)) score += 3;
      else score += 1; // matched the library name only
    }
    score -= name.length / 100; // prefer shorter, more generic names on ties
    scored.push({ id, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export async function searchLibrary(query: string, kind: Kind, limit = 25) {
  const m = await top();
  if (kind === "footprint") {
    const idx = await fpIndex();
    const pads = new Map<string, number>();
    for (const [lib, rows] of Object.entries(idx)) for (const [name, n] of rows) pads.set(`${lib}:${name}`, n);
    const hits = rank([...pads.keys()], query, limit);
    return { libraryTag: m.tag, results: hits.map((h) => ({ libId: h.id, pads: pads.get(h.id) })) };
  }
  const libs = m.libs.filter((l) => l.kind === "symbol").map((l) => l.id);
  const lists = await mapLimit(libs, 16, async (lib) => (await namesInLib(lib)).map((n) => `${lib}:${n}`));
  const hits = rank(lists.flat(), query, limit);
  return {
    libraryTag: m.tag,
    results: hits.map((h) => ({ libId: h.id })),
    tip: hits.length ? undefined : "No match. Try a shorter or more generic name (e.g. R, C, LED, AMS1117, USB_C_Receptacle) or a library name (Device, Connector, Regulator_Linear).",
  };
}

// ---- s-expression helpers -------------------------------------------------

/** End index (exclusive) of the balanced form starting at `start` ("(" there). */
function formEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  throw new Error("Unbalanced s-expression in library part");
}

/** Every balanced form whose head matches `head` (e.g. "(pin "), in order. */
function forms(text: string, head: RegExp): string[] {
  const out: string[] = [];
  const re = new RegExp(head.source, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = formEnd(text, m.index);
    out.push(text.slice(m.index, end));
    re.lastIndex = end;
  }
  return out;
}

const prop = (name: string, text: string) =>
  new RegExp(`\\(property\\s+"${name}"\\s+"((?:[^"\\\\]|\\\\.)*)"`).exec(text)?.[1] || undefined;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

function splitId(libId: string): [string, string] {
  const i = libId.indexOf(":");
  if (i <= 0) throw new Error(`"${libId}" is not a library id; use Library:Name from search_library.`);
  return [libId.slice(0, i), libId.slice(i + 1)];
}

async function body(libId: string, kind: Kind): Promise<string> {
  const [lib, name] = splitId(libId);
  const text = await src().getItemBody(lib, kind, name);
  if (!text) throw new Error(`${libId} was not found in the ${kind} libraries.`);
  return text;
}

// ---- symbols ---------------------------------------------------------------

async function symbolDefinition(libId: string): Promise<string> {
  const cached = symbolDefs.get(libId);
  if (cached) return cached;
  const [, name] = splitId(libId);
  const text = await body(libId, "symbol");
  const start = text.search(new RegExp(`\\(symbol\\s+"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  if (start < 0) throw new Error(`${libId}: symbol body not found`);
  const def = text.slice(start, formEnd(text, start)).replace(/^\(symbol\s+"[^"]*"/, `(symbol "${libId.replace(/"/g, '\\"')}"`);
  symbolDefs.set(libId, def);
  return def;
}

export async function describeSymbol(libId: string) {
  const def = await symbolDefinition(libId);
  const pins: { unit: number; number?: string; name?: string; type?: string; at: [number, number]; angle: number }[] = [];
  const units = forms(def.slice(1), /\(symbol\s+"/); // the unit sub-symbols inside the definition
  for (const u of units) {
    const unit = Number(/^\(symbol\s+"[^"]*_(\d+)_\d+"/.exec(u)?.[1] ?? 0);
    for (const p of forms(u, /\(pin\s/)) {
      const at = /\(at\s+([-\d.]+)\s+([-\d.]+)(?:\s+([-\d.]+))?\)/.exec(p);
      pins.push({
        unit,
        type: /^\(pin\s+(\w+)/.exec(p)?.[1],
        name: /\(name\s+"((?:[^"\\]|\\.)*)"/.exec(p)?.[1],
        number: /\(number\s+"((?:[^"\\]|\\.)*)"/.exec(p)?.[1],
        at: [r3(Number(at?.[1] ?? 0)), r3(Number(at?.[2] ?? 0))],
        angle: Number(at?.[3] ?? 0),
      });
    }
  }
  return {
    libId,
    description: prop("Description", def),
    keywords: prop("ki_keywords", def),
    defaultFootprint: prop("Footprint", def),
    footprintFilters: prop("ki_fp_filters", def),
    referencePrefix: prop("Reference", def),
    units: Math.max(1, ...pins.map((p) => p.unit)),
    pins: pins.slice(0, 200),
    pinsTruncated: pins.length > 200,
    howToPlace:
      `Place it with (symbol (lib_id "${libId}") (at X Y 0) (unit 1) (uuid "new") (property "Reference" "R1" (at X Y 0)) (property "Value" "10k" (at X Y 0)) (pin "1" (uuid "new")) …). ` +
      "Pin positions here are in the library's frame (Y up): with rotation 0, a pin's connection point on the sheet is (X + pin.x, Y - pin.y). " +
      "unit 0 pins belong to every unit. Ki-Flow adds the library definition to the schematic automatically.",
  };
}

/** Library definitions for lib_ids used in `upserts` that the schematic doesn't have yet. */
export async function missingLibSymbols(upserts: string[], have: Set<string>, given: string[]): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set([...have, ...given.map((g) => /^\(symbol\s+"([^"]+)"/.exec(g)?.[1] ?? "")]);
  for (const s of upserts) {
    if (!/^\s*\(symbol[\s)]/.test(s)) continue;
    const id = /\(lib_id\s+"([^"]+)"\)/.exec(s)?.[1];
    if (!id || seen.has(id) || !baseDir) continue;
    seen.add(id);
    out.push(await symbolDefinition(id)); // throws a clear error for an unknown part
  }
  return out;
}

/** The model may name library symbols by id ("Device:R") instead of pasting definitions. */
export async function expandLibSymbols(entries: string[]): Promise<string[]> {
  return Promise.all(entries.map((e) => (e.trim().startsWith("(") ? e : symbolDefinition(e.trim()))));
}

// ---- footprints ------------------------------------------------------------

export async function describeFootprint(libId: string) {
  const text = await body(libId, "footprint");
  const pads = forms(text, /\(pad\s/).map((p) => {
    const head = /^\(pad\s+"((?:[^"\\]|\\.)*)"\s+(\w+)\s+(\w+)/.exec(p);
    const at = /\(at\s+([-\d.]+)\s+([-\d.]+)/.exec(p);
    const size = /\(size\s+([-\d.]+)\s+([-\d.]+)\)/.exec(p);
    return {
      number: head?.[1],
      type: head?.[2],
      shape: head?.[3],
      at: [r3(Number(at?.[1] ?? 0)), r3(Number(at?.[2] ?? 0))],
      size: size ? [Number(size[1]), Number(size[2])] : undefined,
    };
  });
  const court: number[][] = [];
  for (const g of forms(text, /\(fp_(?:line|rect|poly|circle|arc)\s/)) {
    if (!/\(layer\s+"F\.CrtYd"\)/.test(g)) continue;
    for (const m of g.matchAll(/\((?:start|end|xy|center|mid)\s+([-\d.]+)\s+([-\d.]+)\)/g)) court.push([Number(m[1]), Number(m[2])]);
  }
  const xs = court.map((c) => c[0]!), ys = court.map((c) => c[1]!);
  return {
    libId,
    description: /\(descr\s+"((?:[^"\\]|\\.)*)"/.exec(text)?.[1],
    pads: pads.slice(0, 300),
    padsTruncated: pads.length > 300,
    courtyard: court.length ? { minX: r3(Math.min(...xs)), minY: r3(Math.min(...ys)), maxX: r3(Math.max(...xs)), maxY: r3(Math.max(...ys)) } : undefined,
    howToPlace: "Use place_footprint. Pad positions are relative to the footprint origin, before rotation.",
  };
}

export interface PlaceFootprintArgs {
  lib_id: string;
  reference: string;
  value?: string;
  x: number;
  y: number;
  rotation?: number;
  pad_nets?: Record<string, string>;
  label?: string;
}

/**
 * A board-ready (footprint …) for a library footprint: library id, position,
 * reference/value, nets on pads, and (uuid "new") placeholders. Front side only.
 * `numberedNets` maps net name → code when the board still writes (net N "name").
 */
export async function buildFootprint(a: PlaceFootprintArgs, numberedNets: Map<string, number> | null): Promise<string> {
  const [, name] = splitId(a.lib_id);
  let fp = (await body(a.lib_id, "footprint")).trim();
  const rot = Number(a.rotation ?? 0) || 0;
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  if (!fp.startsWith(`(footprint "${name}"`) && !fp.startsWith(`(footprint ${name}`)) {
    throw new Error(`${a.lib_id}: unexpected footprint file`);
  }
  fp = fp.replace(/^\(footprint\s+(?:"[^"]*"|\S+)/, `(footprint "${esc(a.lib_id)}"`);
  // Placement right after the layer line.
  fp = fp.replace(/\(layer\s+"F\.Cu"\)/, (m) => `${m}\n  (uuid "new")\n  (at ${r3(a.x)} ${r3(a.y)}${rot ? ` ${rot}` : ""})`);
  if (!fp.includes('(uuid "new")')) throw new Error(`${a.lib_id}: only front-side (F.Cu) footprints can be placed.`);
  // Library-only header fields that don't belong on a board.
  fp = fp.replace(/\n\s*\((?:version|generator|generator_version)\s+[^()]*\)/g, "");
  fp = fp.replace(/(\(property\s+"Reference"\s+)"[^"]*"/, `$1"${esc(a.reference)}"`);
  if (a.value) fp = fp.replace(/(\(property\s+"Value"\s+)"[^"]*"/, `$1"${esc(a.value)}"`);

  // Text and pad angles are absolute on a board: add the footprint rotation.
  const rotateAt = (form: string) =>
    form.replace(/\(at\s+([-\d.]+)\s+([-\d.]+)(?:\s+([-\d.]+))?\)/, (_m, x, y, ang) => {
      const total = ((Number(ang ?? 0) + rot) % 360 + 360) % 360;
      return `(at ${x} ${y}${total ? ` ${r3(total)}` : ""})`;
    });
  const nets = a.pad_nets ?? {};
  let out = "";
  let i = 0;
  const re = /\((pad|property|fp_text)\s/g;
  for (let m = re.exec(fp); m; m = re.exec(fp)) {
    if (m.index === 0) continue;
    const end = formEnd(fp, m.index);
    let form = fp.slice(m.index, end);
    if (rot) form = rotateAt(form);
    if (m[1] === "pad") {
      form = form.replace(/\(uuid\s+"[^"]*"\)/, '(uuid "new")');
      const num = /^\(pad\s+"((?:[^"\\]|\\.)*)"/.exec(form)?.[1];
      const net = num !== undefined ? nets[num] : undefined;
      if (net) {
        const code = numberedNets?.get(net);
        if (numberedNets && code === undefined) throw new Error(`Net "${net}" doesn't exist on this board yet.`);
        form = form.replace(/\)\s*$/, ` (net ${code !== undefined ? `${code} ` : ""}"${esc(net)}"))`);
      }
    }
    out += fp.slice(i, m.index) + form;
    i = end;
    re.lastIndex = end;
  }
  out += fp.slice(i);
  // Any other nested uuid becomes fresh too.
  return out.replace(/\(uuid\s+"[0-9a-f-]{36}"\)/g, '(uuid "new")');
}
