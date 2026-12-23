import { cn } from "cn";
import type { ReactNode } from "react";
import { BackButton } from "@/back";

/** Where the arrow shows: in a wider window the sidebar, or the list beside the page, is the way back. */
const BACK = { phone: "hidden phone:inline-flex", compact: "hidden compact:inline-flex", always: "" };

/**
 * docs/ui.md#尺寸: the title of a page, with the arrow back on its left (`up` as in `BackButton`) and
 * a `note` under it. The row is as high as the controls some pages have beside it, so that the title is
 * at the same height on every page.
 */
export function PageTitle({
  children,
  up,
  back = "phone",
  note,
}: {
  children: string;
  up?: () => void;
  back?: keyof typeof BACK;
  note?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="flex h-[38px] items-center gap-1">
        <BackButton up={up} className={cn("-ml-2", BACK[back])} />
        <h1 className="truncate text-2xl font-semibold phone:text-[22px]">{children}</h1>
      </div>
      {note && <p className="mt-0.5 text-sm text-muted-foreground">{note}</p>}
    </div>
  );
}
