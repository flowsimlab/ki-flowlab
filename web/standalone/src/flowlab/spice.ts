/**
 * SPICE simulation for FlowLab runs: a netlist built from the open schematic's
 * live connectivity (kicadSheetNets) and each part's simulation fields (read
 * from the saved .kicad_sch text), run in the ngspice service worker
 * (globalThis.ngspiceService, see wasm/ngspice-service.ts), results trimmed to
 * a JSON file FlowLab shows and lets the user edit and re-run.
 *
 * Supported without model files: R, C, L, independent V/I sources (DC, SIN,
 * PULSE, AC), diodes and LEDs (generic models), NPN/PNP and N/P-MOSFETs
 * (generic models), and anything with an inline Sim.Params model on a basic
 * device. Parts needing a vendor model (ICs, regulators, MCUs) are left out
 * and listed in `warnings`.
 */

export interface SimNetPin {
  ref: string;
  pin: string;
  name: string;
  libId?: string;
}
export interface SimNet {
  net: string;
  pins: SimNetPin[];
}

export interface SimSymbol {
  ref: string;
  libId: string;
  value: string;
  fields: Record<string, string>;
}

export interface SimVector {
  name: string;
  unit: string;
  values?: number[];
  /** AC analyses: magnitude in dB and phase in degrees. */
  mag?: number[];
  phase?: number[];
}

export interface SimResult {
  version: 1;
  analysis: string;
  ranAt: string;
  ok: boolean;
  error?: string;
  warnings: string[];
  netlist: string;
  /** "op" | "tran" | "ac" | "dc" | other ngspice plot type. */
  kind: string;
  scale?: { name: string; unit: string; values: number[] };
  vectors: SimVector[];
  /** Operating point: node voltages and source currents. */
  op?: Record<string, number>;
}

/* ------------------------------------------------------------ the schematic */

/** Placed symbols (not the lib_symbols cache) and their fields, from .kicad_sch text. */
export function schematicSymbols(text: string): SimSymbol[] {
  const out = new Map<string, SimSymbol>();
  const libStart = text.indexOf("(lib_symbols");
  const libEnd = libStart >= 0 ? matchParen(text, libStart) : -1;
  const re = /\(symbol\s+\(lib_id\s+"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (libStart >= 0 && m.index > libStart && m.index < libEnd) continue;
    const end = matchParen(text, m.index);
    if (end < 0) break;
    const body = text.slice(m.index, end + 1);
    const fields: Record<string, string> = {};
    const pr = /\(property\s+"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"/g;
    let f: RegExpExecArray | null;
    while ((f = pr.exec(body))) fields[unescape(f[1]!)] = unescape(f[2]!);
    // The instance reference (hierarchical designs keep it under (instances …)).
    const inst = /\(reference\s+"((?:[^"\\]|\\.)*)"/.exec(body);
    const ref = inst ? unescape(inst[1]!) : fields.Reference ?? "";
    if (!ref || ref.startsWith("#")) {
      re.lastIndex = end;
      continue;
    }
    if (!out.has(ref)) out.set(ref, { ref, libId: m[1]!, value: fields.Value ?? "", fields });
    re.lastIndex = end;
  }
  return [...out.values()];
}

const unescape = (s: string) => s.replace(/\\(.)/g, "$1");

function matchParen(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/* ------------------------------------------------------------------ values */

/** KiCad value text → SPICE number text: "4k7" → "4.7k", "10M" → "10Meg", "100nF" → "100n". */
export function spiceValue(raw: string): string | null {
  let s = raw.trim().replace(/[Ωω]|ohms?$/gi, "").replace(/\s+/g, "");
  const rkm = /^(\d+)([pnuµmkKMGRr])(\d+)$/.exec(s); // 4k7, 2R2, 4n7
  if (rkm) s = `${rkm[1]}.${rkm[3]}${/[rR]/.test(rkm[2]!) ? "" : rkm[2]}`;
  const m = /^([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*(meg|[pnuµmkKMGT]?)/i.exec(s);
  if (!m) return null;
  let p = m[2] ?? "";
  if (/^meg$/i.test(p) || p === "M") p = "Meg";
  else if (p === "µ") p = "u";
  else if (p === "K") p = "k";
  return `${m[1]}${p}`;
}

/** Sim.Params "dc=5 ampl=1 f=1k" → { dc: "5", ampl: "1", f: "1k" }. */
export function simParams(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (s ?? "").matchAll(/([A-Za-z_][\w.]*)\s*=\s*("[^"]*"|\S+)/g)) out[m[1]!.toLowerCase()] = m[2]!.replace(/^"|"$/g, "");
  return out;
}

const num = (v: string | undefined, d = "0") => (v ? spiceValue(v) ?? v : d);

/* ----------------------------------------------------------------- netlist */

const GROUND = /^(gnd[a-z]*|0|vss|agnd|dgnd|earth|com)$/i;

function nodeName(net: string, used: Map<string, string>): string {
  const bare = net.replace(/^\//, "");
  if (GROUND.test(bare)) return "0";
  const prior = used.get(net);
  if (prior) return prior;
  let n = bare.replace(/\+/g, "p").replace(/-/g, "m").replace(/[^A-Za-z0-9_]/g, "_").replace(/^[^A-Za-z]/, "n$&").slice(0, 40) || "n";
  let i = 1;
  const base = n;
  while ([...used.values()].includes(n)) n = `${base}_${i++}`;
  used.set(net, n);
  return n;
}

type DeviceKind = "R" | "C" | "L" | "V" | "I" | "D" | "LED" | "NPN" | "PNP" | "NMOS" | "PMOS";

function deviceOf(sym: SimSymbol): DeviceKind | null {
  const dev = (sym.fields["Sim.Device"] ?? "").toUpperCase();
  const lib = sym.libId.toLowerCase();
  if (dev) {
    if (["R", "C", "L", "V", "I", "D", "NPN", "PNP", "NMOS", "PMOS"].includes(dev)) return dev as DeviceKind;
    return null; // SPICE (needs a library file), subcircuits, behavioural…
  }
  const prefix = sym.ref.replace(/[^A-Za-z]/g, "").toUpperCase();
  if (/led/.test(lib) || /^LED/.test(prefix)) return "LED";
  if (prefix === "R" || prefix === "RV") return "R";
  if (prefix === "C") return "C";
  if (prefix === "L") return "L";
  if (prefix === "V" || /simulation_spice:v/.test(lib)) return "V";
  if (prefix === "I" || /simulation_spice:i/.test(lib)) return "I";
  if (prefix === "D") return "D";
  if (prefix === "Q") {
    if (/npn/.test(lib)) return "NPN";
    if (/pnp/.test(lib)) return "PNP";
    if (/nmos|n-?mos|q_nmos/.test(lib)) return "NMOS";
    if (/pmos|p-?mos|q_pmos/.test(lib)) return "PMOS";
  }
  if (prefix === "BT" || /battery/.test(lib)) return "V";
  return null;
}

/** Order a part's nodes the way its SPICE element expects. */
function orderedNodes(kind: DeviceKind, sym: SimSymbol, pins: SimNetPin[], node: (p: SimNetPin) => string): string[] | null {
  const byName = (...names: string[]) => {
    for (const n of names) {
      const p = pins.find((x) => x.name.toUpperCase() === n);
      if (p) return node(p);
    }
    return null;
  };
  const mapped = sym.fields["Sim.Pins"];
  if (mapped) {
    // "1=+ 2=-" or "1=C 2=B 3=E": model pin order follows the right-hand names as listed.
    const pairs = [...mapped.matchAll(/(\S+)=(\S+)/g)].map((m) => ({ pin: m[1]!, model: m[2]! }));
    const order = kind === "NPN" || kind === "PNP" ? ["C", "B", "E"] : kind === "NMOS" || kind === "PMOS" ? ["D", "G", "S"] : kind === "D" || kind === "LED" ? ["A", "K"] : null;
    const pick = (pin: string) => {
      const p = pins.find((x) => x.pin === pin);
      return p ? node(p) : null;
    };
    const list = order
      ? order.map((o) => pick(pairs.find((x) => x.model.toUpperCase() === o)?.pin ?? ""))
      : pairs.map((x) => pick(x.pin));
    return list.every(Boolean) ? (list as string[]) : null;
  }
  switch (kind) {
    case "D":
    case "LED": {
      const a = byName("A", "ANODE"), k = byName("K", "CATHODE");
      if (a && k) return [a, k];
      // Device:D numbering: 1 = K, 2 = A.
      const p1 = pins.find((p) => p.pin === "1"), p2 = pins.find((p) => p.pin === "2");
      return p1 && p2 ? [node(p2), node(p1)] : null;
    }
    case "NPN":
    case "PNP": {
      const c = byName("C"), b = byName("B"), e = byName("E");
      return c && b && e ? [c, b, e] : null;
    }
    case "NMOS":
    case "PMOS": {
      const d = byName("D"), g = byName("G"), s = byName("S");
      return d && g && s ? [d, g, s, s] : null;
    }
    default: {
      const plus = byName("+", "V+"), minus = byName("-", "V-");
      if (plus && minus) return [plus, minus];
      const sorted = [...pins].sort((a, b) => a.pin.localeCompare(b.pin, undefined, { numeric: true }));
      return sorted.length >= 2 ? [node(sorted[0]!), node(sorted[1]!)] : null;
    }
  }
}

/** A source's SPICE spec from its fields/value: "DC 5", "SIN(0 1 1k)", "PULSE(…)", plus "AC 1". */
function sourceSpec(sym: SimSymbol): string {
  const t = (sym.fields["Sim.Type"] ?? "").toUpperCase();
  const p = simParams(sym.fields["Sim.Params"]);
  const ac = p.ac ? ` AC ${num(p.ac)}` : "";
  if (t === "SIN" || p.ampl) return `DC ${num(p.dc)} SIN(${num(p.dc)} ${num(p.ampl, "1")} ${num(p.f, "1k")} ${num(p.td)} ${num(p.theta)} ${num(p.ph)})${ac}`;
  if (t === "PULSE" || p.y2 !== undefined) return `PULSE(${num(p.y1)} ${num(p.y2, "1")} ${num(p.td)} ${num(p.tr, "1n")} ${num(p.tf, "1n")} ${num(p.tw, "1m")} ${num(p.per, "2m")})${ac}`;
  if (p.dc) return `DC ${num(p.dc)}${ac}`;
  // Value like "5V", "DC 3.3", "SIN(0 1 1k)" (older KiCad), or a battery's "3V".
  const v = sym.value.trim();
  if (/^(sin|pulse|pwl|exp|sffm|ac|dc)\b/i.test(v)) return v + ac;
  const n = spiceValue(v);
  return `DC ${n ?? "0"}${ac || (sym.ref.toUpperCase().startsWith("V") ? " AC 1" : "")}`;
}

export interface Netlist {
  text: string;
  warnings: string[];
  /** SPICE node names for the probe list (no ground). */
  nodes: string[];
}

export function buildNetlist(title: string, nets: SimNet[], symbols: SimSymbol[], analysis: string): Netlist {
  const warnings: string[] = [];
  const used = new Map<string, string>();
  const pinsOf = new Map<string, { pin: SimNetPin; net: string }[]>();
  for (const n of nets) for (const p of n.pins) pinsOf.set(p.ref, [...(pinsOf.get(p.ref) ?? []), { pin: p, net: n.net }]);
  const lines: string[] = [`* ${title.replace(/\n/g, " ")} (FlowLab, from Ki-Flow)`];
  const models = new Map<string, string>();
  const skipped: string[] = [];

  for (const sym of symbols) {
    if ((sym.fields["Sim.Enable"] ?? "1") === "0" || /^(dnp|exclude)/i.test(sym.fields["Sim.Exclude"] ?? "")) continue;
    const kind = deviceOf(sym);
    const conn = pinsOf.get(sym.ref) ?? [];
    if (!conn.length) continue; // not wired
    if (!kind) {
      skipped.push(sym.ref);
      continue;
    }
    const node = (p: SimNetPin) => nodeName(conn.find((c) => c.pin === p)?.net ?? "", used);
    const nodes = orderedNodes(kind, sym, conn.map((c) => c.pin), node);
    if (!nodes) {
      warnings.push(`${sym.ref}: couldn't tell which pin is which, so it was left out.`);
      continue;
    }
    const p = simParams(sym.fields["Sim.Params"]);
    const name = sym.ref.replace(/[^A-Za-z0-9_]/g, "_");
    // SPICE element names start with their type letter; keep the reference readable.
    const el = (letter: string) => (name.toUpperCase().startsWith(letter) ? name : `${letter}_${name}`);
    const val = (key: string) => {
      const v = p[key] ?? spiceValue(sym.value);
      return v ? num(v) : null;
    };
    switch (kind) {
      case "R":
      case "C":
      case "L": {
        const v = val(kind.toLowerCase());
        if (!v) {
          warnings.push(`${sym.ref}: no value ("${sym.value}"), left out.`);
          continue;
        }
        lines.push(`${el(kind)} ${nodes[0]} ${nodes[1]} ${v}`);
        break;
      }
      case "V":
      case "I":
        lines.push(`${el(kind)} ${nodes[0]} ${nodes[1]} ${sourceSpec(sym)}`);
        break;
      case "D":
      case "LED": {
        const model = kind === "LED" ? "DLED_FLOWLAB" : "D_FLOWLAB";
        models.set(model, kind === "LED" ? `.model ${model} D(IS=1e-19 N=1.9 RS=5 BV=5)` : `.model ${model} D(IS=1e-14 N=1 RS=0.1 BV=100)`);
        lines.push(`${el("D")} ${nodes[0]} ${nodes[1]} ${model}`);
        if (!p.is && !sym.fields["Sim.Device"]) warnings.push(`${sym.ref}: generic ${kind === "LED" ? "LED" : "diode"} model.`);
        break;
      }
      case "NPN":
      case "PNP": {
        const model = `Q${kind}_FLOWLAB`;
        models.set(model, `.model ${model} ${kind}(BF=100 IS=1e-14 VAF=100)`);
        lines.push(`${el("Q")} ${nodes.join(" ")} ${model}`);
        warnings.push(`${sym.ref}: generic ${kind} transistor model.`);
        break;
      }
      case "NMOS":
      case "PMOS": {
        const model = `M${kind}_FLOWLAB`;
        models.set(model, `.model ${model} ${kind}(LEVEL=1 VTO=${kind === "NMOS" ? "1.5" : "-1.5"} KP=0.5)`);
        lines.push(`${el("M")} ${nodes.join(" ")} ${model}`);
        warnings.push(`${sym.ref}: generic MOSFET model.`);
        break;
      }
    }
  }
  if (skipped.length) warnings.unshift(`Left out (no SPICE model in the design): ${skipped.join(", ")}. Add a model to simulate them.`);
  // Keep every node from floating: ngspice rejects nodes without a DC path to ground.
  const nodeSet = [...new Set([...used.values()])];
  for (const n of nodeSet) lines.push(`R_FLOWLAB_GMIN_${n.replace(/[^A-Za-z0-9_]/g, "_")} ${n} 0 1e12`);
  lines.push(...models.values());
  for (const d of analysis.split(/\n/).map((l) => l.trim()).filter(Boolean)) lines.push(d.startsWith(".") ? d : `.${d}`);
  lines.push(".end");
  return { text: lines.join("\n"), warnings, nodes: nodeSet };
}

/* ------------------------------------------------------------------ runner */

const MAX_POINTS = 800;
const MAX_VECTORS = 24;

function thin(xs: number[], keep: number[]): number[] {
  return keep.map((i) => xs[i]!);
}

function keepIndexes(n: number): number[] {
  if (n <= MAX_POINTS) return [...Array(n).keys()];
  const step = (n - 1) / (MAX_POINTS - 1);
  return [...Array(MAX_POINTS).keys()].map((i) => Math.round(i * step));
}

const unitOf = (name: string, kind: string) =>
  /^(time)$/i.test(name) ? "s" : /^frequency$/i.test(name) ? "Hz" : /#branch$|^i\(/i.test(name) ? "A" : kind === "ac" ? "dB" : "V";

export async function runSimulation(netlist: Netlist, analysis: string): Promise<SimResult> {
  const base: SimResult = {
    version: 1,
    analysis,
    ranAt: new Date().toISOString(),
    ok: false,
    warnings: netlist.warnings,
    netlist: netlist.text,
    kind: "",
    vectors: [],
  };
  const svc = globalThis.ngspiceService;
  if (!svc) return { ...base, error: "The simulator isn't available in this editor." };
  const call = async (req: Parameters<typeof svc.request>[0]) => {
    const r = await svc.request(req);
    if (r.error) throw new Error(r.error);
    return r;
  };
  try {
    await call({ kind: "init" });
    const circ = await call({ kind: "circ", lines: netlist.text.split("\n") });
    if ((circ.ret ?? 0) !== 0) throw new Error("ngspice couldn't read the netlist (see it below).");
    const run = await call({ kind: "command", cmd: "run" });
    if ((run.ret ?? 0) !== 0) throw new Error("ngspice stopped with an error while simulating.");
    for (let i = 0; i < 600 && (await call({ kind: "running" })).running; i++) await new Promise((r) => setTimeout(r, 100));
    const plot = (await call({ kind: "cur_plot" })).name ?? "";
    const kind = plot.replace(/\d+$/, "");
    const names = (await call({ kind: "all_vecs", plot })).names ?? [];
    const vec = async (name: string) => call({ kind: "get_vec_info", name: `${plot}.${name}` });

    if (kind === "op") {
      const op: Record<string, number> = {};
      for (const n of names) {
        const v = await vec(n);
        const x = v.real?.[0];
        if (typeof x === "number" && !/^r_flowlab_gmin/i.test(n)) op[n] = x;
      }
      return { ...base, ok: true, kind, op };
    }
    const scaleName = names.find((n) => /^(time|frequency|v-sweep|i-sweep|temp-sweep)$/i.test(n)) ?? names[0] ?? "";
    const scaleV = await vec(scaleName);
    const scaleVals = scaleV.real ? Array.from(scaleV.real) : scaleV.comp ? Array.from(scaleV.comp).filter((_, i) => i % 2 === 0) : [];
    const keep = keepIndexes(scaleVals.length);
    const vectors: SimVector[] = [];
    for (const n of names) {
      if (n === scaleName || /r_flowlab_gmin/i.test(n) || vectors.length >= MAX_VECTORS) continue;
      const v = await vec(n);
      if (v.comp) {
        const c = Array.from(v.comp);
        const mag: number[] = [], phase: number[] = [];
        for (let i = 0; i < c.length / 2; i++) {
          const re = c[2 * i]!, im = c[2 * i + 1]!;
          mag.push(20 * Math.log10(Math.max(1e-30, Math.hypot(re, im))));
          phase.push((Math.atan2(im, re) * 180) / Math.PI);
        }
        vectors.push({ name: n, unit: "dB", mag: thin(mag, keep), phase: thin(phase, keep) });
      } else if (v.real) {
        vectors.push({ name: n, unit: unitOf(n, kind), values: thin(Array.from(v.real), keep) });
      }
    }
    return { ...base, ok: true, kind, scale: { name: scaleName, unit: unitOf(scaleName, kind), values: thin(scaleVals, keep) }, vectors };
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}

export const SIM_RESULT_PATH = ".flowlab/sim/result.json";
