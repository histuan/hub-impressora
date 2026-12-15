import {
  DEFAULT_BRAND_ID,
  getPublicBrandProfile,
  type PublicBrandProfile,
} from "@lapin/shared";

export interface ActiveBrandAssets {
  readonly logoSrc: string | null;
  readonly wordmarkSrc: string | null;
  readonly faviconHref: string | null;
  readonly faviconType: string | null;
}

/**
 * Node/typecheck fallback module. During `vite dev` and `vite build`,
 * `brand-profile.plugin.ts` replaces this module with a build-time virtual module
 * containing only the active installation's public metadata and assets.
 */
export const ACTIVE_BRAND: PublicBrandProfile =
  getPublicBrandProfile(DEFAULT_BRAND_ID);

export const ACTIVE_BRAND_ASSETS: ActiveBrandAssets = {
  logoSrc: null,
  wordmarkSrc: null,
  faviconHref: null,
  faviconType: null,
};
