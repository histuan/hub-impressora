import { z } from "zod";

export const BRAND_ENV_KEY = "PRINT_HUB_BRAND" as const;
export const DEFAULT_BRAND_ID = "seal" as const;
export const SUPPORTED_BRAND_IDS = ["seal", "lapin"] as const;

export type BrandId = (typeof SUPPORTED_BRAND_IDS)[number];

export const BrandIdSchema = z.enum(SUPPORTED_BRAND_IDS);

export const AUTHOR_CREDIT = {
  label: "Developed by Thiago Uchoa Gomes",
  url: "https://github.com/histuan",
} as const;

export interface PublicBrandProfile {
  readonly id: BrandId;
  readonly productName: string;
  readonly brandName: string;
  readonly appShort: string;
  readonly orgSuffix: string | null;
  readonly subtitle: string;
  readonly institution: string | null;
  readonly htmlTitle: string;
  readonly htmlDescription: string;
  readonly homeAria: string;
  readonly logoAlt: string;
  readonly wordmarkAlt: string | null;
  readonly logoStyle: "seal" | "institutional";
}

export interface BrandInstallationDefaults {
  readonly adminDisplayName: string;
  readonly mockPrinters: {
    readonly k1MaxName: string;
    readonly ender3V2Name: string;
  };
}

export interface BrandProfile extends PublicBrandProfile {
  readonly defaults: BrandInstallationDefaults;
}

const BRAND_PROFILES: Record<BrandId, BrandProfile> = {
  seal: {
    id: "seal",
    productName: "Seal Print Hub",
    brandName: "Seal",
    appShort: "Print Hub",
    orgSuffix: null,
    subtitle: "Painel de controle de impressoras 3D",
    institution: null,
    htmlTitle: "Seal Print Hub · Painel de Impressoras 3D",
    htmlDescription:
      "Painel web para monitorar impressoras 3D, validar G-code, gerenciar a fila e confirmar mesa livre.",
    homeAria: "Seal Print Hub: início",
    logoAlt: "Símbolo do Seal Print Hub",
    wordmarkAlt: "Seal Print Hub",
    logoStyle: "seal",
    defaults: {
      adminDisplayName: "Administrador",
      mockPrinters: {
        k1MaxName: "K1 Max (Simulada)",
        ender3V2Name: "Ender-3 V2 (Simulada)",
      },
    },
  },
  lapin: {
    id: "lapin",
    productName: "LAPIN Print Hub",
    brandName: "LAPIN",
    appShort: "Print Hub",
    orgSuffix: "TEC Unifor",
    subtitle: "Laboratório de Pesquisa e Inovação · TEC Unifor",
    institution: "Universidade de Fortaleza",
    htmlTitle: "LAPIN Print Hub · Painel de Impressoras 3D",
    htmlDescription:
      "Painel web do laboratório LAPIN (TEC Unifor) para monitorar impressoras 3D, validar G-code e confirmar mesa livre.",
    homeAria: "LAPIN Print Hub: início",
    logoAlt: "Logo oficial do LAPIN",
    wordmarkAlt: null,
    logoStyle: "institutional",
    defaults: {
      adminDisplayName: "Administrador LAPIN",
      mockPrinters: {
        k1MaxName: "LAPIN K1 Max (Simulada)",
        ender3V2Name: "LAPIN Ender-3 V2 (Simulada)",
      },
    },
  },
};

function formatSupportedBrandIds(): string {
  const quoted = SUPPORTED_BRAND_IDS.map((id) => `"${id}"`);
  if (quoted.length <= 2) {
    return quoted.join(" or ");
  }
  return `${quoted.slice(0, -1).join(", ")}, or ${quoted[quoted.length - 1]}`;
}

export function resolveBrandId(
  rawValue: string | undefined,
  sourceLabel?: string,
): BrandId {
  if (rawValue === undefined) {
    return DEFAULT_BRAND_ID;
  }

  const normalized = rawValue.trim().toLowerCase();
  const originSuffix = sourceLabel ? ` (from ${sourceLabel})` : "";
  const allowedList = formatSupportedBrandIds();

  if (normalized.length === 0) {
    throw new Error(
      `Invalid ${BRAND_ENV_KEY}: empty value${originSuffix}. Use ${allowedList}, or unset ${BRAND_ENV_KEY} to use the default ("${DEFAULT_BRAND_ID}").`,
    );
  }

  const parsed = BrandIdSchema.safeParse(normalized);
  if (parsed.success) {
    return parsed.data;
  }

  const safePreview = JSON.stringify(rawValue.trim().slice(0, 64));
  throw new Error(
    `Unknown ${BRAND_ENV_KEY}=${safePreview}${originSuffix}. Expected ${allowedList}.`,
  );
}

export interface BrandResolutionResult {
  readonly brand: BrandId;
  readonly source: string;
}

export function resolveBrandFromSources(
  processEnv: Record<string, string | undefined>,
  envFileValues?: Record<string, string | undefined>,
  envFileLabel = ".env",
): BrandResolutionResult {
  if (
    Object.hasOwn(processEnv, BRAND_ENV_KEY) &&
    processEnv[BRAND_ENV_KEY] !== undefined
  ) {
    return {
      brand: resolveBrandId(processEnv[BRAND_ENV_KEY], "process environment"),
      source: "process.env",
    };
  }

  if (
    envFileValues &&
    Object.hasOwn(envFileValues, BRAND_ENV_KEY) &&
    envFileValues[BRAND_ENV_KEY] !== undefined
  ) {
    return {
      brand: resolveBrandId(envFileValues[BRAND_ENV_KEY], envFileLabel),
      source: envFileLabel,
    };
  }

  return {
    brand: DEFAULT_BRAND_ID,
    source: "default",
  };
}

export function getBrandProfile(brandId: BrandId): BrandProfile {
  return BRAND_PROFILES[brandId];
}

export function getPublicBrandProfile(brandId: BrandId): PublicBrandProfile {
  const { defaults: _defaults, ...publicProfile } = BRAND_PROFILES[brandId];
  return publicProfile;
}
