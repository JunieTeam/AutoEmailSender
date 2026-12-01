import { queryOptions } from "@tanstack/react-query";
import { call } from "./call";
import type { Nothing, Operations } from "./types";

/** The operations that need no input. */
type Inputless = { [K in keyof Operations]: Nothing extends Operations[K]["input"] ? K : never }[keyof Operations];

/** The query of an operation that needs no input, keyed by its name, which refreshing it by name matches. */
export function callQuery<K extends Inputless>(op: K) {
  return queryOptions({ queryKey: [op], queryFn: () => call(op, {}) });
}
