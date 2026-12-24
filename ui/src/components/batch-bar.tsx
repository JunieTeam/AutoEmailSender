import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import { cn } from "cn";
import type { Failure } from "@/api/types";
import { FailureNote } from "@/components/failure";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { scrollsSideways } from "@/sideways";

/**
 * docs/ui.md#导师列表和资料: floats at the bottom middle of the table area while mentors are ticked, rising in
 * when it appears and sinking away when cleared. The area under it needs room to scroll the last rows
 * clear of it. Clearing does not forget an action still running: its error shows here when it fails.
 */
export function BatchBar({
  count,
  more,
  errors,
  onClear,
  children,
}: {
  count: number;
  /** Beside the count, as a way to tick more. */
  more?: ReactNode;
  /** What failed and why. */
  errors: { lead: string; failure: Failure }[];
  onClear: () => void;
  children: ReactNode;
}) {
  // An error outlasts the ticks, which may be cleared while the action is still running.
  const shown = count > 0 || errors.length > 0;
  // While sinking away it still reads as it did, not "已选 0 位".
  const [last, setLast] = useState(count);
  if (count > 0 && count !== last) setLast(count);
  const ticked = count || (shown ? 0 : last);
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4" inert={!shown}>
      <div
        className={cn(
          "pointer-events-auto max-w-full rounded-lg bg-background shadow-pop transition-[opacity,translate,visibility] duration-240 ease-out",
          !shown && "invisible translate-y-3 opacity-0 duration-160 ease-in",
        )}
      >
        {errors.map((e) => (
          <FailureNote
            key={e.lead}
            className="px-4 pt-2.5 text-sm text-destructive"
            lead={e.lead}
            failure={e.failure}
          />
        ))}
        <div ref={scrollsSideways} className="flex items-center gap-1 overflow-x-auto p-1.5 scrollbar-none">
          <Button variant="ghost" size="icon" aria-label="取消选择" onClick={onClear}>
            <X strokeWidth={1.6} />
          </Button>
          {ticked > 0 && (
            <>
              <span className="pr-2 text-sm whitespace-nowrap">已选 {ticked} 位</span>
              {more}
              {children}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Asks once more before a destructive action, saying what will happen (docs/ui.md#通用). */
export function Confirm({
  trigger,
  message,
  action,
  side = "top",
  onConfirm,
}: {
  trigger: ReactElement;
  message: ReactNode;
  action: string;
  side?: "top" | "bottom";
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={trigger} />
      <PopoverContent side={side} align="end" className="w-80 p-3">
        <div>{message}</div>
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="quiet" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            {action}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
