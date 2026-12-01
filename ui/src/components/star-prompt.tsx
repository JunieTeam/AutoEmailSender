import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { call, failureOf } from "@/api/call";
import type { StarAnswer } from "@/api/types";
import { FailureNote } from "@/components/failure";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";

const REPOSITORY = "https://github.com/JunieTeam/AutoEmailSender";

/**
 * Invites to star the project once enough emails were sent (docs/ui.md#交互). Read once a run, so
 * reaching the count while sending waits for the next: static, it is read again neither by
 * refreshing after an Agent or a phone nor on focus, and a failed read is not retried. Closing it is
 * "later".
 */
export function StarPrompt() {
  const queryClient = useQueryClient();
  const prompt = useQuery({
    queryKey: ["getStarPrompt"],
    queryFn: () => call("getStarPrompt", {}),
    staleTime: "static",
    gcTime: Infinity,
    retryOnMount: false,
  }).data;
  const answer = useMutation({
    mutationFn: (given: StarAnswer) => call("answerStarPrompt", { answer: given }),
    onSuccess: () => queryClient.setQueryData(["getStarPrompt"], null),
  });
  if (!prompt) return null;
  const reply = (given: StarAnswer) => {
    if (given === "open") void openUrl(REPOSITORY);
    answer.mutate(given);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !answer.isPending && reply("later")}>
      <DialogContent className="w-[460px]">
        <DialogHeader>觉得好用吗？</DialogHeader>
        <DialogBody className="flex flex-col gap-2 text-sm leading-relaxed">
          <p>
            你已经用 Auto Email Sender 发出了 {prompt.sent} 封邮件。如果帮到了你，欢迎在 GitHub 给项目点个 Star
            支持一下～
          </p>
          <p className="text-muted-foreground">也可以推荐给身边的同学哦～</p>
        </DialogBody>
        <DialogFooter>
          <div className="grow text-sm text-destructive" role="alert">
            {answer.error && <FailureNote failure={failureOf(answer.error)} />}
          </div>
          <Button variant="ghost" disabled={answer.isPending} onClick={() => reply("later")}>
            下次再说
          </Button>
          <Button variant="quiet" disabled={answer.isPending} onClick={() => reply("starred")}>
            已经点过了
          </Button>
          <Button disabled={answer.isPending} onClick={() => reply("open")}>
            去点 Star
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
