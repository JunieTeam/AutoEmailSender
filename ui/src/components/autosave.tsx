import { cn } from "cn";
import type { ReactNode } from "react";
import { failureOf, isCutOff } from "@/api/call";
import { FailureNote } from "@/components/failure";
import { Button } from "@/components/ui/button";

/** Why what was typed is not saved. On a phone cut off from the computer it is saved by itself later. */
export function SaveFailed({
  what,
  error,
  className,
  onRetry,
}: {
  what: string;
  error: Error;
  className?: string;
  onRetry: () => void;
}) {
  if (isCutOff(error))
    return <p className={cn("text-sm text-muted-foreground", className)}>{what}尚未保存，重新连接电脑后自动保存</p>;
  return (
    <FailureNote
      className={cn("text-sm text-destructive", className)}
      lead={`${what}未能保存：`}
      failure={failureOf(error)}
    >
      <Button className="ml-2" variant="quiet" size="sm" onClick={onRetry}>
        重试
      </Button>
    </FailureNote>
  );
}

/**
 * docs/ui.md#通用: what was typed here was not saved, as the same text changed elsewhere meanwhile. The
 * user picks the one to keep; the other goes. `children` shows how the one from elsewhere differs, once
 * it has been read.
 */
export function SaveConflict({
  what,
  onTake,
  onKeep,
  children,
}: {
  what: string;
  onTake: () => void;
  onKeep: () => void;
  children?: ReactNode;
}) {
  return (
    <div role="alert" className="flex flex-col gap-3 rounded-lg bg-warning-soft px-4 py-3 text-sm">
      <p className="text-warning">{what}刚在别处改过，这里写的尚未保存。请选择保留哪一份。</p>
      {children && (
        <div className="flex flex-col gap-1.5">
          <p className="text-muted-foreground">和这里写的相比，别处的是：</p>
          {children}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button className="bg-background" variant="quiet" disabled={!children} onClick={onTake}>
          用别处的
        </Button>
        <Button className="bg-background" variant="quiet" disabled={!children} onClick={onKeep}>
          用这里的
        </Button>
      </div>
    </div>
  );
}
