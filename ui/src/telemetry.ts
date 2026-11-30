import type { AnyRouter } from "@tanstack/react-router";
import { call } from "./api/call";
import type { Problem } from "./api/types";

/**
 * Counts `name` once for the anonymous usage statistics (docs/development.md#使用统计). A count
 * that fails is let go: the core logs the failed call, and a count is not worth troubling the user.
 */
export function countTelemetry(name: string) {
  call("countTelemetry", { name }).catch(() => undefined);
}

/** Counts each page opened, by its route's template: "/mentors/$mentorId" as `page.mentors/mentorId`. */
export function countPages(router: AnyRouter) {
  router.subscribe("onResolved", ({ pathChanged }) => {
    const route = router.state.matches.at(-1)?.routeId;
    if (pathChanged && route) countTelemetry(`page.${route.replace(/^\/|\$/g, "") || "home"}`);
  });
}

/** Counts how the window looks as the UI starts: its width's band (docs/ui.md#尺寸) and appearance. */
export function countLook() {
  const width = innerWidth <= 760 ? "phone" : innerWidth <= 1240 ? "narrow" : "wide";
  countTelemetry(`width.${width}`);
  countTelemetry(`theme.${document.documentElement.dataset.theme === "dark" ? "dark" : "light"}`);
}

/** Counts the problems the pre-send check still had when the user went ahead. */
export function countProblems(problems: Problem[]) {
  for (const problem of problems) countTelemetry(`check.${problem.kind}`);
}
