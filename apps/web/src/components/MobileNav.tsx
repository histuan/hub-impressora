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
        {STRINGS.nav.printers}
      </Link>
      <Link
        to={{ name: "upload" }}
        aria-current={route.name === "upload" ? "page" : undefined}
      >
        <Icon name="upload" />
        {STRINGS.nav.uploadShort}
      </Link>
      <Link
        to={{ name: "history" }}
        aria-current={route.name === "history" ? "page" : undefined}
      >
        <Icon name="history" />
        {STRINGS.nav.history}
      </Link>
      {user?.role === "admin" && (
        <Link
          to={{ name: "admin" }}
          aria-current={route.name === "admin" ? "page" : undefined}
        >
          <Icon name="shield" />
          {STRINGS.nav.admin}
        </Link>
      )}
    </nav>
  );
}
