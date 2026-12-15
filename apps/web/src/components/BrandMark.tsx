import { useState } from "react";
import { ACTIVE_BRAND, ACTIVE_BRAND_ASSETS } from "../brand-runtime.js";
import { STRINGS } from "../strings/pt-br.js";

export interface BrandMarkProps {
  variant: "topbar" | "login";
}

export function BrandMark({ variant }: BrandMarkProps) {
  const [logoFailed, setLogoFailed] = useState(false);
  const [wordmarkFailed, setWordmarkFailed] = useState(false);

  const logoSrc = ACTIVE_BRAND_ASSETS.logoSrc;
  const wordmarkSrc = ACTIVE_BRAND_ASSETS.wordmarkSrc;
  const showLogo = Boolean(logoSrc) && !logoFailed;
  const showWordmark = Boolean(wordmarkSrc) && !wordmarkFailed;
  const isSealStyle = ACTIVE_BRAND.logoStyle === "seal";

  if (variant === "topbar") {
    if (isSealStyle) {
      return (
        <>
          {showLogo && logoSrc && (
            <img
              className="brand-logo brand-logo-seal"
              src={logoSrc}
              width="34"
              height="34"
              alt=""
              aria-hidden="true"
              onError={() => setLogoFailed(true)}
            />
          )}
          {showWordmark && wordmarkSrc ? (
            <img
              className="brand-wordmark"
              src={wordmarkSrc}
              width="149"
              height="18"
              alt=""
              aria-hidden="true"
              onError={() => setWordmarkFailed(true)}
            />
          ) : (
            <span className="brand-txt">
              <b>{STRINGS.brand.fullTitle}</b>
            </span>
          )}
        </>
      );
    }

    return (
      <>
        {showLogo && logoSrc && (
          <img
            className="brand-logo"
            src={logoSrc}
            width="34"
            height="34"
            alt={STRINGS.brand.logoAlt}
            onError={() => setLogoFailed(true)}
          />
        )}
        <span className="brand-txt">
          <b>{STRINGS.brand.lab}</b>
          <small className="brand-sub">
            {STRINGS.brand.appShort}
            {STRINGS.brand.orgSuffix ? (
              <span className="brand-org"> · {STRINGS.brand.orgSuffix}</span>
            ) : null}
          </small>
        </span>
      </>
    );
  }

  if (isSealStyle) {
    return (
      <div className="login-brand login-brand-seal">
        {showLogo && logoSrc && (
          <img
            className="brand-logo brand-logo-seal"
            src={logoSrc}
            width="46"
            height="46"
            alt=""
            aria-hidden="true"
            onError={() => setLogoFailed(true)}
          />
        )}
        <div className="login-brand-copy">
          <h1 className="login-brand-wordmark-heading">
            {showWordmark && wordmarkSrc ? (
              <img
                className="login-wordmark"
                src={wordmarkSrc}
                width="198"
                height="24"
                alt={STRINGS.brand.fullTitle}
                onError={() => setWordmarkFailed(true)}
              />
            ) : (
              STRINGS.login.heading
            )}
          </h1>
          <p>{STRINGS.brand.subtitle}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="login-brand">
      {showLogo && logoSrc && (
        <img
          className="brand-logo"
          src={logoSrc}
          width="42"
          height="42"
          alt={STRINGS.brand.logoAlt}
          onError={() => setLogoFailed(true)}
        />
      )}
      <div className="login-brand-copy">
        <h1>{STRINGS.login.heading}</h1>
        <p>{STRINGS.brand.subtitle}</p>
      </div>
    </div>
  );
}
