import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { call, failureOf } from "@/api/call";
import { FailureNote } from "@/components/failure";
import type { AgentCli, McpClient } from "@/api/types";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, ExpandChevron } from "@/components/ui/collapsible";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { PhonesRow } from "./phones";
import { Row, Section, SwitchButton, SwitchRow } from "./settings";

const MAC = navigator.userAgent.includes("Mac");

const CLIENTS: [McpClient, string, string][] = [
  ["claudeDesktop", "Claude Desktop", "重新打开 Claude Desktop 后生效"],
  ["claudeCode", "Claude Code", "新开的 Claude Code 会话里生效"],
  ["cursor", "Cursor", "重新打开 Cursor 后生效"],
];

/** Settings › 应用 › 手机和 Agent (docs/ui.md). */
export function RemoteSection() {
  return (
    <Section title="手机和 Agent">
      <PhonesRow />
      <AgentRows />
    </Section>
  );
}

function AgentRows() {
  const queryClient = useQueryClient();
  const access = useQuery({ queryKey: ["getAgentAccess"], queryFn: () => call("getAgentAccess", {}) });
  const save = useMutation({
    mutationFn: (enabled: boolean) => call("setAgentAccess", { enabled }),
    onSuccess: async (_, enabled) => {
      await queryClient.cancelQueries({ queryKey: ["getAgentAccess"] });
      queryClient.setQueryData(["getAgentAccess"], enabled);
    },
  });
  return (
    <>
      <Row label="Agent">
        <SwitchRow
          label="允许 Agent 连接"
          summary="让你自己的 Agent 通过 MCP 或命令行使用这个应用"
          help={{
            name: "agent",
            body: (
              <>
                <p>
                  Agent 指 Claude、Cursor
                  这类聊天和编程助手，或你写的脚本。界面上能做的它都能做，包括替你填写邮箱授权码和 API
                  Key，但看不到已保存的。
                </p>
                <p>
                  发信给导师、永久删除、同意把数据发给模型服务商之前，应用会弹出“Agent 请求”，你点“允许”后才会执行。
                </p>
                <p>Agent 读到的导师资料、邮件和材料文字，会交给它所用的模型服务商。应用开着时 Agent 才能连上。</p>
              </>
            ),
          }}
          control={
            <SwitchButton
              label="允许 Agent 连接"
              checked={access.data ?? false}
              disabled={access.data === undefined || save.isPending}
              onClick={() => save.mutate(!access.data)}
            />
          }
        >
          {access.error && (
            <FailureNote className="text-sm text-destructive" lead="设置未能加载：" failure={failureOf(access.error)} />
          )}
          {save.error && (
            <FailureNote className="text-sm text-destructive" lead="设置未能保存：" failure={failureOf(save.error)} />
          )}
        </SwitchRow>
      </Row>
      {access.data && (
        <>
          <McpRow />
          <CliRow />
        </>
      )}
    </>
  );
}

function McpRow() {
  const [open, setOpen] = useState<McpClient | null>(null);
  const [written, setWritten] = useState<McpClient[]>([]);
  const [shown, setShown] = useState(false);
  const text = useQuery({ queryKey: ["mcpConfigText"], queryFn: () => call("mcpConfigText", {}) });
  const copy = useMutation({ mutationFn: (config: string) => navigator.clipboard.writeText(config) });
  return (
    <Row label="MCP">
      <p className="text-sm text-muted-foreground">
        接入后，在这些工具里直接说要做什么，比如“把这个网页上的导师加进 Auto Email Sender”
      </p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {CLIENTS.map(([client, name, effect]) => (
          <li key={client} className="flex items-center justify-between gap-4 px-4 py-2.5">
            <div className="min-w-0">
              <p>{name}</p>
              {written.includes(client) && <p className="text-sm text-muted-foreground">已写入，{effect}</p>}
            </div>
            <Button variant="quiet" className="shrink-0" onClick={() => setOpen(client)}>
              写入配置
            </Button>
          </li>
        ))}
        <li className="px-4 py-2.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p>其他工具</p>
              <p className="text-sm text-muted-foreground">{copy.isSuccess ? "已复制，" : "复制后"}加进它的 MCP 配置</p>
            </div>
            <div className="flex shrink-0 gap-1">
              <Button variant="ghost" disabled={!text.data} onClick={() => setShown(!shown)} aria-expanded={shown}>
                <ExpandChevron />
                查看配置
              </Button>
              <Button variant="quiet" disabled={!text.data} onClick={() => text.data && copy.mutate(text.data)}>
                复制配置
              </Button>
            </div>
          </div>
          <Collapsible open={shown && !!text.data}>
            <CollapsibleContent className="pt-2">
              <pre className="rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
                {text.data}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        </li>
      </ul>
      {text.error && (
        <FailureNote className="text-sm text-destructive" lead="未能生成配置：" failure={failureOf(text.error)} />
      )}
      {copy.error && (
        <FailureNote className="text-sm text-destructive" lead="未能复制：" failure={failureOf(copy.error)} />
      )}
      {open && (
        <McpDialog
          client={open}
          onClose={() => setOpen(null)}
          onWritten={() => {
            setWritten((clients) => [...clients, open]);
            setOpen(null);
          }}
        />
      )}
    </Row>
  );
}

/** What writing the configuration changes, shown before it is written (docs/ui.md). */
function McpDialog({ client, onClose, onWritten }: { client: McpClient; onClose: () => void; onWritten: () => void }) {
  const name = CLIENTS.find(([c]) => c === client)?.[1];
  const preview = useQuery({
    queryKey: ["previewMcpConfig", client],
    queryFn: () => call("previewMcpConfig", { client }),
    gcTime: 0,
  });
  const write = useMutation({ mutationFn: () => call("writeMcpConfig", { client }), onSuccess: onWritten });
  const copy = useMutation({ mutationFn: (commands: string) => navigator.clipboard.writeText(commands) });
  const p = preview.data;
  return (
    <Dialog open onOpenChange={(open) => !open && !write.isPending && onClose()}>
      <DialogContent className="w-[560px]">
        <DialogHeader>写入 {name} 的配置</DialogHeader>
        <DialogBody className="space-y-3 py-4 text-sm">
          {p && (
            <>
              {p.commands.length > 0 ? (
                <>
                  <p>{p.writeUnavailable ?? "会运行 Claude Code 自己的命令添加："}</p>
                  <pre className="rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
                    {p.commands.join("\n")}
                  </pre>
                  {!p.writeUnavailable && (
                    <p className="text-muted-foreground">
                      Claude Code 把配置存在 <span className="break-all select-text">{p.path}</span>。
                    </p>
                  )}
                </>
              ) : (
                <>
                  <p>会改这个文件，其他内容不动：</p>
                  <p className="break-all text-muted-foreground select-text">{p.path}</p>
                </>
              )}
              <p>{p.exists ? "里面已经有 autoemail，会换成：" : "加入的内容："}</p>
              <pre className="rounded-lg bg-muted px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">
                {p.server}
              </pre>
            </>
          )}
          {preview.isPending && <p className="text-muted-foreground">正在读取配置…</p>}
          {preview.error && (
            <FailureNote className="text-destructive" lead="无法写入：" failure={failureOf(preview.error)} />
          )}
          {write.error && (
            <FailureNote className="text-destructive" lead="未能写入：" failure={failureOf(write.error)} />
          )}
          {copy.error && <FailureNote className="text-destructive" lead="未能复制：" failure={failureOf(copy.error)} />}
        </DialogBody>
        <DialogFooter className="justify-end">
          <Button variant="ghost" onClick={onClose} disabled={write.isPending}>
            取消
          </Button>
          {p?.writeUnavailable ? (
            <Button onClick={() => copy.mutate(p.commands.join("\n"))}>{copy.isSuccess ? "已复制" : "复制命令"}</Button>
          ) : (
            <Button onClick={() => write.mutate()} disabled={!p || write.isPending}>
              写入
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CliRow() {
  const queryClient = useQueryClient();
  const cli = useQuery({ queryKey: ["getAgentCli"], queryFn: () => call("getAgentCli", {}) });
  const change = useMutation({
    mutationFn: (op: "installAgentCli" | "uninstallAgentCli") => call(op, {}),
    onSuccess: (data: AgentCli) => queryClient.setQueryData(["getAgentCli"], data),
  });
  const busy = !cli.data || change.isPending;
  const state = cli.data?.state;
  return (
    <Row label="命令行">
      <p className="text-sm text-muted-foreground">
        {state?.kind === "installed" ? (
          <>
            已安装，在{MAC ? "" : "新开的"}终端里输入 <code>autoemail</code> 使用，比如 <code>autoemail list</code>{" "}
            列出能做的事。装在 <span className="break-all select-text">{cli.data?.location}</span>。
          </>
        ) : state?.kind === "oldLocation" ? (
          <>
            终端里的 autoemail 还指向以前的应用（<span className="break-all select-text">{state.target}</span>
            ），更新后将改用当前应用
          </>
        ) : state?.kind === "occupied" ? (
          <>
            <span className="break-all select-text">{cli.data?.location}</span>{" "}
            已是其他程序，为避免覆盖，未安装。将它删除或改名后，回到这里安装。
          </>
        ) : (
          `给只能运行命令的 Agent 和脚本用。${MAC ? "装好后在终端里直接输入 autoemail 即可使用，安装时可能要输入电脑的密码。" : "装好后在新开的终端里直接输入 autoemail 即可使用。"}`
        )}
      </p>
      <div className="flex gap-2">
        {(state === undefined || state.kind === "notInstalled") && (
          <Button variant="quiet" disabled={busy} onClick={() => change.mutate("installAgentCli")}>
            安装命令行工具
          </Button>
        )}
        {state?.kind === "oldLocation" && (
          <Button variant="quiet" disabled={busy} onClick={() => change.mutate("installAgentCli")}>
            更新
          </Button>
        )}
        {(state?.kind === "installed" || state?.kind === "oldLocation") && (
          <Button variant="quiet" disabled={busy} onClick={() => change.mutate("uninstallAgentCli")}>
            卸载
          </Button>
        )}
      </div>
      {cli.error && (
        <FailureNote className="text-sm text-destructive" lead="未能读取：" failure={failureOf(cli.error)} />
      )}
      {change.error && <FailureNote className="text-sm text-destructive" failure={failureOf(change.error)} />}
    </Row>
  );
}
