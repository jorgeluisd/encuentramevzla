import { cedulaMatchKey, normalizeCedulaCell } from "./cedula-cell";

describe("normalizeCedulaCell", () => {
  it("keeps a valid cédula (≥ 6 digits) in prod-compatible form", () => {
    expect(normalizeCedulaCell("99.000.111")).toEqual({
      normalized: "99000111",
      isDocValid: true,
      isMinorSentinel: false,
      wasSentinel: false,
    });
    expect(normalizeCedulaCell("V-99000444").normalized).toBe("V99000444");
  });

  it("maps textual sentinels to null and flags them as sentinels", () => {
    for (const s of ["-", "SIN CI", "SIN C.I", "NPD", "no tiene", "NO POSEE", "S/D", "SIN CEDULA"]) {
      const cell = normalizeCedulaCell(s);
      expect(cell.normalized).toBeNull();
      expect(cell.isDocValid).toBe(false);
      expect(cell.wasSentinel).toBe(true);
    }
  });

  it("derives is_minor from minor-indicating sentinels without losing the signal", () => {
    expect(normalizeCedulaCell("INFANTE").isMinorSentinel).toBe(true);
    expect(normalizeCedulaCell("[Menor]").isMinorSentinel).toBe(true);
    expect(normalizeCedulaCell("MENOR").isMinorSentinel).toBe(true);
    expect(normalizeCedulaCell("[Menor]").normalized).toBeNull();
    expect(normalizeCedulaCell("SIN CI").isMinorSentinel).toBe(false);
  });

  it("treats empty as neither valid nor sentinel", () => {
    expect(normalizeCedulaCell("")).toEqual({
      normalized: null,
      isDocValid: false,
      isMinorSentinel: false,
      wasSentinel: false,
    });
    expect(normalizeCedulaCell("   ").wasSentinel).toBe(false);
  });

  it("builds a match key that strips leading zeros and rejects short numbers", () => {
    expect(cedulaMatchKey("0099000111")).toBe("99000111");
    expect(cedulaMatchKey("V99000111")).toBe("99000111");
    expect(cedulaMatchKey("99000111")).toBe("99000111");
    expect(cedulaMatchKey("123")).toBeNull();
    expect(cedulaMatchKey(null)).toBeNull();
  });
});
