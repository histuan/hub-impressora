export type AppRoute =
  | { name: "dashboard" }
  | { name: "printer-detail"; printerId: string }
  | { name: "upload"; preselectPrinterId?: string }
  | { name: "history" }
  | { name: "profile" }
  | { name: "admin" };

export function parseRoute(pathname: string, search: string = ""): AppRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/") {
    return { name: "dashboard" };
  }
  if (clean === "/upload") {
    const params = new URLSearchParams(search);
    const printer = params.get("printer")?.trim();
    return printer
      ? { name: "upload", preselectPrinterId: printer }
      : { name: "upload" };
  }
  if (clean === "/history") {
    return { name: "history" };
  }
  if (clean === "/profile") {
    return { name: "profile" };
  }
  if (clean === "/admin") {
    return { name: "admin" };
  }
  const detailMatch = /^\/printers\/([^/]+)$/.exec(clean);
  if (detailMatch?.[1]) {
    try {
      return {
        name: "printer-detail",
        printerId: decodeURIComponent(detailMatch[1]),
      };
    } catch {
      return { name: "dashboard" };
    }
  }
  return { name: "dashboard" };
}

export function buildRoutePath(route: AppRoute): string {
  switch (route.name) {
    case "dashboard":
      return "/";
    case "upload":
      return route.preselectPrinterId
        ? `/upload?printer=${encodeURIComponent(route.preselectPrinterId)}`
        : "/upload";
    case "history":
      return "/history";
    case "profile":
      return "/profile";
    case "admin":
      return "/admin";
    case "printer-detail":
      return `/printers/${encodeURIComponent(route.printerId)}`;
  }
}
