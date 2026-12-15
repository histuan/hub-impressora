import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AUTHOR_CREDIT,
  BRAND_ENV_KEY,
  BrandIdSchema,
  DEFAULT_BRAND_ID,
  getBrandProfile,
  getPublicBrandProfile,
  resolveBrandFromSources,
  resolveBrandId,
  SUPPORTED_BRAND_IDS,
} from "../dist/index.js";

const INSTITUTIONAL_FORBIDDEN_RE =
  /\b(lapin|unifor|fortaleza|laborat[oó]rio|tcc)\b/i;

describe("@lapin/shared installation brand profiles", () => {
  it("defaults to seal when PRINT_HUB_BRAND is absent", () => {
    assert.equal(BRAND_ENV_KEY, "PRINT_HUB_BRAND");
    assert.equal(DEFAULT_BRAND_ID, "seal");
    assert.deepEqual([...SUPPORTED_BRAND_IDS], ["seal", "lapin"]);
    assert.equal(resolveBrandId(undefined), "seal");
    assert.deepEqual(resolveBrandFromSources({}, {}), {
      brand: "seal",
      source: "default",
    });
  });

  it("accepts seal and lapin with safe whitespace and case normalization", () => {
    assert.equal(resolveBrandId("seal"), "seal");
    assert.equal(resolveBrandId("lapin"), "lapin");
    assert.equal(resolveBrandId("  SEAL  "), "seal");
    assert.equal(resolveBrandId(" LaPiN "), "lapin");
    assert.equal(BrandIdSchema.parse("seal"), "seal");
    assert.equal(BrandIdSchema.parse("lapin"), "lapin");
  });

  it("rejects empty, whitespace-only, and unknown values with clear errors", () => {
    for (const emptyValue of ["", " ", "   ", "\t\n"]) {
      assert.throws(
        () => resolveBrandId(emptyValue, ".env"),
        /PRINT_HUB_BRAND.*vazi|empty/i,
      );
    }

    for (const unknownValue of [
      "unifor",
      "nexo",
      "default",
      "seal-2",
      "$(touch pwn)",
    ]) {
      assert.throws(
        () => resolveBrandId(unknownValue, "process.env"),
        /PRINT_HUB_BRAND.*seal.*lapin/i,
      );
    }
  });

  it("gives process environment strict precedence over .env even when empty or invalid", () => {
    assert.deepEqual(
      resolveBrandFromSources(
        { PRINT_HUB_BRAND: "seal" },
        { PRINT_HUB_BRAND: "lapin" },
        ".env",
      ),
      { brand: "seal", source: "process.env" },
    );

    assert.deepEqual(
      resolveBrandFromSources(
        { PRINT_HUB_BRAND: "lapin" },
        { PRINT_HUB_BRAND: "seal" },
        ".env",
      ),
      { brand: "lapin", source: "process.env" },
    );

    assert.deepEqual(
      resolveBrandFromSources(
        { PRINT_HUB_BRAND: undefined },
        { PRINT_HUB_BRAND: "lapin" },
        ".env",
      ),
      { brand: "lapin", source: ".env" },
    );

    // Explicit empty string in process.env must fail instead of falling back to .env
    assert.throws(
      () =>
        resolveBrandFromSources(
          { PRINT_HUB_BRAND: "" },
          { PRINT_HUB_BRAND: "lapin" },
          ".env",
        ),
      /PRINT_HUB_BRAND/i,
    );

    // Explicit invalid value in process.env must fail instead of falling back to .env
    assert.throws(
      () =>
        resolveBrandFromSources(
          { PRINT_HUB_BRAND: "invalid" },
          { PRINT_HUB_BRAND: "lapin" },
          ".env",
        ),
      /PRINT_HUB_BRAND/i,
    );

    // Empty or invalid value in .env when process.env omits it must fail
    assert.throws(
      () => resolveBrandFromSources({}, { PRINT_HUB_BRAND: "" }, ".env"),
      /PRINT_HUB_BRAND/i,
    );
    assert.throws(
      () => resolveBrandFromSources({}, { PRINT_HUB_BRAND: "unknown" }, ".env"),
      /PRINT_HUB_BRAND/i,
    );
  });

  it("keeps the author credit constant and independent of the active brand", () => {
    assert.equal(AUTHOR_CREDIT.label, "Developed by Thiago Uchoa Gomes");
    assert.equal(AUTHOR_CREDIT.url, "https://github.com/histuan");
  });

  it("excludes all institutional LAPIN/UNIFOR copy from the public Seal profile", () => {
    const seal = getBrandProfile("seal");
    assert.equal(seal.id, "seal");
    assert.equal(seal.productName, "Seal Print Hub");
    assert.equal(seal.orgSuffix, null);
    assert.equal(seal.institution, null);
    assert.equal(seal.logoStyle, "seal");
    assert.equal(seal.wordmarkAlt, "Seal Print Hub");

    const serialized = JSON.stringify(seal);
    assert.equal(
      INSTITUTIONAL_FORBIDDEN_RE.test(serialized),
      false,
      `Seal profile leaked institutional text: ${serialized}`,
    );

    const publicSeal = getPublicBrandProfile("seal");
    assert.equal("defaults" in publicSeal, false);
    assert.equal("uiCopy" in publicSeal, false);
    assert.equal(
      INSTITUTIONAL_FORBIDDEN_RE.test(JSON.stringify(publicSeal)),
      false,
    );
  });

  it("preserves the full LAPIN institutional profile and defaults", () => {
    const lapin = getBrandProfile("lapin");
    assert.equal(lapin.id, "lapin");
    assert.equal(lapin.productName, "LAPIN Print Hub");
    assert.equal(lapin.brandName, "LAPIN");
    assert.equal(lapin.appShort, "Print Hub");
    assert.equal(lapin.orgSuffix, "TEC Unifor");
    assert.equal(
      lapin.subtitle,
      "Laboratório de Pesquisa e Inovação · TEC Unifor",
    );
    assert.equal(lapin.institution, "Universidade de Fortaleza");
    assert.equal(lapin.logoAlt, "Logo oficial do LAPIN");
    assert.equal(lapin.logoStyle, "institutional");
    assert.equal(lapin.wordmarkAlt, null);
    assert.equal(lapin.defaults.adminDisplayName, "Administrador LAPIN");
    assert.equal(
      lapin.defaults.mockPrinters.k1MaxName,
      "LAPIN K1 Max (Simulada)",
    );
    assert.equal(
      lapin.defaults.mockPrinters.ender3V2Name,
      "LAPIN Ender-3 V2 (Simulada)",
    );

    const publicLapin = getPublicBrandProfile("lapin");
    assert.equal("defaults" in publicLapin, false);
  });
});
