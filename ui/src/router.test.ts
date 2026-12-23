// @vitest-environment happy-dom
import { expect, test } from "vitest";

// The phone's page has the computer in the address (docs/development.md#手机远程); its reload and the
// browser's back button read a page from the address alone.
test("a page keeps its search beside the computer a phone's address names", async () => {
  history.replaceState(null, "", "/m/3.0.0/?c=room#/tasks?tab=plan");
  const { router } = await import("./router");
  const at = () => [router.history.location.pathname, router.history.location.search];
  expect(at()).toEqual(["/tasks", "?tab=plan"]);
  router.history.push("/find?tab=library");
  router.history.flush();
  expect(at()).toEqual(["/find", "?tab=library"]);
  expect(location.href).toBe("http://localhost:3000/m/3.0.0/?c=room#/find?tab=library");
});
