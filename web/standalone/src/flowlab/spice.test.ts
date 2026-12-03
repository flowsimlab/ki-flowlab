import { describe, expect, it } from "vitest";
import { buildNetlist, schematicSymbols, spiceValue } from "./spice";

const SCH = `(kicad_sch (version 20250114)
  (lib_symbols (symbol "Device:R" (property "Reference" "R") (property "Value" "R")))
  (symbol (lib_id "Simulation_SPICE:VDC") (at 50 50 0)
    (property "Reference" "V1") (property "Value" "5V")
    (property "Sim.Device" "V") (property "Sim.Type" "DC") (property "Sim.Params" "dc=5") (property "Sim.Pins" "1=+ 2=-"))
  (symbol (lib_id "Device:R") (at 60 50 0) (property "Reference" "R1") (property "Value" "4k7"))
  (symbol (lib_id "Device:LED") (at 70 50 0) (property "Reference" "D1") (property "Value" "LED"))
  (symbol (lib_id "Device:C") (at 80 50 0) (property "Reference" "C1") (property "Value" "100nF"))
  (symbol (lib_id "MCU_Microchip:ATtiny85") (at 90 50 0) (property "Reference" "U1") (property "Value" "ATtiny85"))
  (symbol (lib_id "power:GND") (at 50 70 0) (property "Reference" "#PWR01") (property "Value" "GND"))
)`;

const NETS = [
  { net: "+5V", pins: [{ ref: "V1", pin: "1", name: "" }, { ref: "R1", pin: "1", name: "" }, { ref: "U1", pin: "8", name: "VCC" }] },
  { net: "/LED", pins: [{ ref: "R1", pin: "2", name: "" }, { ref: "D1", pin: "2", name: "A" }, { ref: "C1", pin: "1", name: "" }] },
  { net: "GND", pins: [{ ref: "V1", pin: "2", name: "" }, { ref: "D1", pin: "1", name: "K" }, { ref: "C1", pin: "2", name: "" }, { ref: "U1", pin: "4", name: "GND" }] },
];

describe("FlowLab SPICE netlist", () => {
  it("reads placed symbols, not the library cache, and skips power symbols", () => {
    const syms = schematicSymbols(SCH);
    expect(syms.map((s) => s.ref)).toEqual(["V1", "R1", "D1", "C1", "U1"]);
    expect(syms[0]!.fields["Sim.Params"]).toBe("dc=5");
  });

  it("converts KiCad values", () => {
    expect(spiceValue("4k7")).toBe("4.7k");
    expect(spiceValue("10M")).toBe("10Meg");
    expect(spiceValue("100nF")).toBe("100n");
    expect(spiceValue("2R2")).toBe("2.2");
    expect(spiceValue("1µ")).toBe("1u");
  });

  it("builds a netlist with ground as 0, anode first, and lists parts without models", () => {
    const n = buildNetlist("Test", NETS, schematicSymbols(SCH), ".op");
    expect(n.text).toContain("V1 p5V 0 DC 5");
    expect(n.text).toContain("R1 p5V LED 4.7k");
    expect(n.text).toContain("D1 LED 0 DLED_FLOWLAB");
    expect(n.text).toContain("C1 LED 0 100n");
    expect(n.text).toMatch(/\.op\n\.end$/);
    expect(n.warnings[0]).toMatch(/U1/);
  });
});
