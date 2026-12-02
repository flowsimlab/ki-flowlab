import { describe, expect, it, vi } from "vitest";

const SYM = `(kicad_symbol_lib (version 20241209) (generator "kicad_symbol_editor")
  (symbol "R" (pin_numbers (hide yes)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "R" (at 2.032 0 90) (effects (font (size 1.27 1.27))))
    (property "Value" "R" (at 0 0 90) (effects (font (size 1.27 1.27))))
    (property "Footprint" "" (at -1.778 0 90) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "Description" "Resistor" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
    (symbol "R_1_1"
      (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
    )
    (embedded_fonts no)
  )
)`;
const FP = `(footprint "R_0603_1608Metric"
  (version 20241229)
  (generator "pcbnew")
  (generator_version "9.0")
  (layer "F.Cu")
  (descr "Resistor SMD 0603")
  (property "Reference" "REF**" (at 0 -1.43 0) (layer "F.SilkS") (uuid "0f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b") (effects (font (size 1 1) (thickness 0.15))))
  (property "Value" "R_0603_1608Metric" (at 0 1.43 0) (layer "F.Fab") (uuid "1f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b") (effects (font (size 1 1) (thickness 0.15))))
  (fp_line (start -1.48 -0.73) (end 1.48 -0.73) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "2f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"))
  (fp_line (start -1.48 0.73) (end 1.48 0.73) (stroke (width 0.05) (type solid)) (layer "F.CrtYd") (uuid "3f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"))
  (pad "1" smd roundrect (at -0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "4f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"))
  (pad "2" smd roundrect (at 0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (uuid "5f0c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b"))
)`;

vi.mock("@/lib/config", () => ({ CDN_LIBS_MANIFEST_URL: "https://cdn.test/libs/kicad/10.0.3/manifest.json" }));
vi.mock("@/wasm/libs/cdn-source", () => ({
  cdnLibsSource: () => ({
    getItemBody: async (lib: string, kind: string, name: string) =>
      lib === "Device" && kind === "symbol" && name === "R" ? SYM : lib === "Resistor_SMD" && kind === "footprint" ? FP : null,
  }),
}));

const lib = await import("./library");

describe("agent library", () => {
  it("describes a symbol's pins and renames the definition for lib_symbols", async () => {
    const d = await lib.describeSymbol("Device:R");
    expect(d.description).toBe("Resistor");
    expect(d.pins.map((p) => [p.number, p.at])).toEqual([["1", [0, 3.81]], ["2", [0, -3.81]]]);
    const defs = await lib.missingLibSymbols(['(symbol (lib_id "Device:R") (at 10 10 0) (uuid "new"))'], new Set(), []);
    expect(defs[0]).toMatch(/^\(symbol "Device:R"/);
    expect(defs[0]).toContain('(symbol "R_1_1"');
    expect(await lib.missingLibSymbols(['(symbol (lib_id "Device:R"))'], new Set(["Device:R"]), [])).toEqual([]);
    await expect(lib.missingLibSymbols(['(symbol (lib_id "Device:Nope"))'], new Set(), [])).rejects.toThrow(/not found/);
  });

  it("builds a placed footprint with nets, rotation and fresh uuids", async () => {
    const fp = await lib.buildFootprint(
      { lib_id: "Resistor_SMD:R_0603_1608Metric", reference: "R7", value: "10k", x: 12.5, y: 20, rotation: 90, pad_nets: { "1": "GND", "2": "+3V3" } },
      null,
    );
    expect(fp).toMatch(/^\(footprint "Resistor_SMD:R_0603_1608Metric"/);
    expect(fp).toContain('(at 12.5 20 90)');
    expect(fp).toContain('(property "Reference" "R7" (at 0 -1.43 90)');
    expect(fp).toContain('(property "Value" "10k"');
    expect(fp).toMatch(/\(pad "1" smd roundrect \(at -0\.825 0 90\)[^]*\(net "GND"\)\)/);
    expect(fp).toContain('(net "+3V3"))');
    expect(fp).not.toMatch(/\(version|\(generator/);
    expect(fp).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    const numbered = await lib.buildFootprint(
      { lib_id: "Resistor_SMD:R_0603_1608Metric", reference: "R8", x: 0, y: 0, pad_nets: { "1": "GND" } },
      new Map([["GND", 1]]),
    );
    expect(numbered).toContain('(net 1 "GND"))');
    await expect(
      lib.buildFootprint({ lib_id: "Resistor_SMD:R_0603_1608Metric", reference: "R9", x: 0, y: 0, pad_nets: { "1": "VBUS" } }, new Map([["GND", 1]])),
    ).rejects.toThrow(/VBUS/);
  });

  it("describes a footprint's pads and courtyard", async () => {
    const d = await lib.describeFootprint("Resistor_SMD:R_0603_1608Metric");
    expect(d.pads).toHaveLength(2);
    expect(d.courtyard).toEqual({ minX: -1.48, minY: -0.73, maxX: 1.48, maxY: 0.73 });
  });
});
