import { type ComponentProps, lazy, Suspense } from "react";
import type { LetterEditor as Editor } from "@/components/letter-editor";
import { loaded } from "@/host";

/** The editor is most of the interface's code; loaded when first needed, it does not slow the start. */
export const loadLetterEditor = () => loaded(import("@/components/letter-editor"));

const LetterEditor = lazy(() => loadLetterEditor().then((m) => ({ default: m.LetterEditor })));

/** `LetterEditor`, loaded the first time one is shown. */
export function LazyLetterEditor(props: ComponentProps<typeof Editor>) {
  return (
    <Suspense fallback={<div className="h-[236px] rounded-md bg-muted" />}>
      <LetterEditor {...props} />
    </Suspense>
  );
}
