import { isAdminRole } from "@lapin/shared";
import { useHub } from "../context/HubContext.js";
import { Link, useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export function MobileNav() {
  const { user } = useHub();
  const { route } = useRouter();
  const isPrintersActive =
    route.name === "dashboard" || route.name === "printer-detail";

  return (
    <nav className="bnav" aria-label={STRINGS.nav.mobileAriaLabel}>
      <Link
        to={{ name: "dashboard" }}
        aria-current={isPrintersActive ? "page" : undefined}
      >
        <Icon name="printer" />
        <span className="bnav-lbl">{STRINGS.nav.printersShort}</span>
      </Link>
      <Link
        to={{ name: "upload" }}
        aria-current={route.name === "upload" ? "page" : undefined}
      >
        <Icon name="upload" />
        <span className="bnav-lbl">{STRINGS.nav.uploadShort}</span>
      </Link>
      <Link
        to={{ name: "history" }}
        aria-current={route.name === "history" ? "page" : undefined}
      >
        <Icon name="history" />
        <span className="bnav-lbl">{STRINGS.nav.history}</span>
      </Link>
      {isAdminRole(user?.role) && (
        <Link
          to={{ name: "admin" }}
          aria-current={route.name === "admin" ? "page" : undefined}
        >
          <Icon name="shield" />
          <span className="bnav-lbl">{STRINGS.nav.admin}</span>
        </Link>
      )}
      <Link
        to={{ name: "profile" }}
        aria-current={route.name === "profile" ? "page" : undefined}
      >
        <Icon name="user" />
        <span className="bnav-lbl">{STRINGS.nav.profile}</span>
      </Link>
    </nav>
  );
}
