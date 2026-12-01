import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, failureOf } from "@/api/call";
import { FailureNote } from "@/components/failure";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";

/**
 * Whether the notice of usage statistics waits to be answered; undefined while unknown. Failing to
 * read it leaves the notice to the next run: nothing is sent until it is answered.
 */
export function useTelemetryNoticeDue(): boolean | undefined {
  const profile = useQuery({ queryKey: ["getProfile"], queryFn: () => call("getProfile", {}) });
  return profile.isPending ? undefined : profile.data?.telemetryChosen === false;
}

const SENT = ["应用版本和系统", "各项功能用了几次", "出错的类别"];
const NOT_SENT = ["姓名、邮箱地址和账号", "导师和学校", "邮件和材料的内容", "API Key 和授权码", "能认出这台电脑的编号"];

function Points({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Tells of the usage statistics (docs/ui.md#交互); answered only with its button, and nothing is sent
 * until then.
 */
export function TelemetryNotice() {
  const queryClient = useQueryClient();
  const [send, setSend] = useState(true);
  const choose = useMutation({
    mutationFn: () => call("setTelemetry", { enabled: send }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["getProfile"] }),
        queryClient.invalidateQueries({ queryKey: ["getTelemetry"] }),
      ]),
  });
  return (
    <Dialog open>
      <DialogContent className="w-[480px]">
        <DialogHeader closable={false}>帮助改进 Auto Email Sender</DialogHeader>
        <DialogBody className="flex flex-col gap-4 text-sm leading-relaxed">
          <p>
            应用会发送匿名的使用统计，帮助我们了解哪些功能常用、哪里容易出错，优先改进最需要的地方。统计不含任何个人信息。
          </p>
          <div className="grid grid-cols-2 gap-6 rounded-lg bg-muted px-4 py-3">
            <Points title="会发送" items={SENT} />
            <Points title="不会发送" items={NOT_SENT} />
          </div>
          <div className="flex flex-col gap-1">
            <label className="flex items-center gap-2">
              <Checkbox checked={send} disabled={choose.isPending} onCheckedChange={setSend} />
              发送匿名使用统计
            </label>
            <p className="text-muted-foreground">随时可以在 设置 › 关于和日志 里关闭，也能查看发送的原文。</p>
          </div>
        </DialogBody>
        <DialogFooter>
          <div className="grow text-sm text-destructive" role="alert">
            {choose.error && <FailureNote failure={failureOf(choose.error)} />}
          </div>
          <Button disabled={choose.isPending} onClick={() => choose.mutate()}>
            继续
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
