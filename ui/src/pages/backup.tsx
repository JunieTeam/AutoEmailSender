import { keepPreviousData, useMutation, type UseMutationResult, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  cancelRestore,
  dailyBackups,
  exportBackup,
  prepareCloudRestore,
  prepareDailyRestore,
  prepareRestore,
  restoreBackup,
} from "@/api/app";
import { call, failureOf } from "@/api/call";
import { callQuery } from "@/api/query";
import { FailureNote } from "@/components/failure";
import type { CloudBackupCopy, RestoreInfo } from "@/api/types";
import { AccountDialog, TermsNotice, useAccount, useTermsOutdated } from "@/components/account";
import { formClose } from "@/components/form";
import { scheduledAt } from "@/components/schedule";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogBody, DialogClose, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { day, fileSize } from "@/format";
import { useNow } from "@/now";
import { desktop } from "@/host";
import { Row, Section, SwitchButton } from "./settings";
import { refresh } from "@/query-client";
import { countTelemetry } from "@/telemetry";

/** Settings › 应用 › 备份 (docs/ui.md#设置). */
export function BackupSection() {
  return (
    <Section title="备份">
      {desktop && <LocalBackup />}
      {desktop && (
        <Row label="自动备份">
          <p className="text-sm text-muted-foreground">每天在这台电脑上备份一次，保留最近 3 份</p>
          <DailyBackups />
        </Row>
      )}
      <CloudBackupRow />
    </Section>
  );
}

function LocalBackup() {
  const exported = useMutation({ mutationFn: exportBackup });
  return (
    <Row
      label="本地备份"
      help={{
        name: "local-backup",
        body: <p>备份里不含邮箱授权码、API Key、整理时保存的网页和日志，恢复后要重新填授权码和 API Key。</p>,
      }}
    >
      <p className="text-sm text-muted-foreground">把全部数据导出成一个文件，换电脑或数据丢失时用它恢复</p>
      <div className="mt-1.5 flex flex-wrap gap-2">
        <Button disabled={exported.isPending} onClick={() => exported.mutate()}>
          {exported.isPending ? "正在导出…" : "导出备份"}
        </Button>
        <RestoreFile />
      </div>
      {exported.data && <p className="text-sm text-muted-foreground">已导出</p>}
      {exported.error && (
        <FailureNote className="text-sm text-destructive" lead="未能导出：" failure={failureOf(exported.error)} />
      )}
    </Row>
  );
}

/** Restores from a file the user picks. */
export function RestoreFile() {
  const prepare = useMutation({ mutationFn: prepareRestore });
  return (
    <>
      <Button variant="quiet" disabled={prepare.isPending} onClick={() => prepare.mutate()}>
        {prepare.isPending ? "正在检查备份…" : "从备份文件恢复"}
      </Button>
      <Prepared restore={prepare} />
    </>
  );
}

/** The backups made each day on this computer, each to restore from. */
export function DailyBackups() {
  const daily = useQuery({ queryKey: ["dailyBackups"], queryFn: dailyBackups });
  const prepare = useMutation({ mutationFn: prepareDailyRestore });
  if (daily.error) {
    return (
      <FailureNote className="text-sm text-destructive" lead="自动备份未能读取：" failure={failureOf(daily.error)} />
    );
  }
  if (!daily.data) return <p className="text-sm text-muted-foreground">正在读取…</p>;
  const { made, failure } = daily.data;
  return (
    <>
      {made.length === 0 && <p className="text-sm">尚无备份</p>}
      {made.map((at) => (
        <div key={at} className="flex items-center justify-between gap-4 text-sm">
          {scheduledAt(at)}
          <Button variant="quiet" size="sm" disabled={prepare.isPending} onClick={() => prepare.mutate(at)}>
            {prepare.isPending && prepare.variables === at ? "正在检查备份…" : "恢复"}
          </Button>
        </div>
      ))}
      {failure && <FailureNote className="text-sm text-destructive" lead="最近一次未能备份：" failure={failure} />}
      <Prepared restore={prepare} />
    </>
  );
}

/** What checking a backup came to: why it cannot be restored, or the question whether to. */
function Prepared({ restore }: { restore: Pick<UseMutationResult<RestoreInfo | null>, "data" | "error" | "reset"> }) {
  if (restore.error) {
    return (
      <FailureNote
        className="basis-full text-sm text-destructive"
        lead="无法恢复："
        failure={failureOf(restore.error)}
      />
    );
  }
  return restore.data && <RestoreDialog info={restore.data} onClose={restore.reset} />;
}

function CloudBackupRow() {
  const account = useAccount();
  const [login, setLogin] = useState(false);
  const state = account.data;
  return (
    <Row label="云端备份">
      {account.error && (
        <FailureNote className="text-sm text-destructive" lead="账号未能读取：" failure={failureOf(account.error)} />
      )}
      {state?.kind === "loggedIn" && <CloudBackup key={state.email} email={state.email} />}
      {state && state.kind !== "loggedIn" && (
        <>
          <p className="text-sm text-muted-foreground">
            登录并开通 Plus 后，可把数据加密备份到云端，换电脑时登录即可恢复
          </p>
          <div className="mt-1.5">
            <Button variant="quiet" onClick={() => setLogin(true)}>
              登录
            </Button>
          </div>
          {login && (
            <AccountDialog
              mode="login"
              email={state.kind === "expired" ? state.email : undefined}
              onClose={() => setLogin(false)}
            />
          )}
        </>
      )}
    </Row>
  );
}

/** What the cloud holds is read from the server per account; the schedule and failures are local. */
function CloudBackup({ email }: { email: string }) {
  const queryClient = useQueryClient();
  const now = useNow();
  // The backup can still be restored, but not changed, until the new terms are agreed to.
  const outdated = useTermsOutdated();
  const local = useQuery(callQuery("getCloudBackup"));
  const server = useQuery({
    // A scheduled backup changes what the cloud holds as well.
    queryKey: ["getCloudBackupServer", email, local.data?.lastBackupAt],
    queryFn: () => call("getCloudBackupServer", {}),
    enabled: local.data !== undefined,
    placeholderData: keepPreviousData,
    meta: { kept: true },
  });
  const askAgain = () => queryClient.invalidateQueries({ queryKey: ["getCloudBackupServer", email] });
  const backUp = useMutation({ mutationFn: () => call("backUpToCloud", {}), onSettled: askAgain });
  const disable = useMutation({ mutationFn: () => call("disableCloudBackup", {}) });
  const restore = useMutation({ mutationFn: prepareCloudRestore });
  const [dialog, setDialog] = useState<"enable" | "replace" | "delete" | null>(null);

  const unreadable = (error: Error) => (
    <div className="flex items-center gap-3">
      <FailureNote className="text-sm text-destructive" lead="云端备份未能读取：" failure={failureOf(error)} />
      <Button variant="quiet" size="sm" onClick={() => void Promise.all([refresh(), askAgain()])}>
        重试
      </Button>
    </div>
  );
  if (local.error) return unreadable(local.error);
  if (!local.data) return <p className="text-sm text-muted-foreground">正在读取…</p>;
  const status = local.data;
  const autoBackup = (
    <div className="flex items-center justify-between gap-4">
      <span className="text-sm">每天自动备份</span>
      <SwitchButton
        label="每天自动备份"
        checked={status.enabled && !disable.isPending}
        disabled={disable.isPending}
        onClick={() => (status.enabled ? disable.mutate() : setDialog("enable"))}
      />
    </div>
  );
  // Offline, automatic backups can still be turned off.
  if (server.error) {
    return (
      <>
        {status.enabled && autoBackup}
        {unreadable(server.error)}
        {disable.error && (
          <FailureNote className="text-sm text-destructive" lead="未能关闭：" failure={failureOf(disable.error)} />
        )}
      </>
    );
  }
  if (!server.data) return <p className="text-sm text-muted-foreground">正在读取…</p>;
  const { plusUntil, deleteAt, backup } = server.data;
  const plus = plusUntil != null && plusUntil > now;
  // Another computer's backup, or one this account's key cannot read: replaced only with consent.
  const other = backup && !(backup.thisDevice && backup.summary) ? backup : null;
  const backingUp = status.enabled && plus && !outdated;
  const replacing = other != null && backingUp && status.replace === other.committedAt;
  const paused = other != null && backingUp && !replacing;
  const running = backUp.isPending || status.running;
  const failure = status.failure
    ? { lead: `${scheduledAt(status.failure.since)} 起备份未成功：`, failure: status.failure }
    : backUp.error && { failure: failureOf(backUp.error) };
  return (
    <>
      {outdated ? (
        <TermsNotice />
      ) : plus ? (
        <>
          {autoBackup}
          <p className="text-sm text-muted-foreground">
            在这台电脑上压缩、加密后上传，数据有变化才上传，每个账号最多 30 MB
          </p>
        </>
      ) : (
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm text-muted-foreground">
            {backup
              ? `Plus 已到期，云端备份已停止。现有的备份仍可恢复${deleteAt == null ? "" : `，将于${day(deleteAt)}删除`}。`
              : "云端备份是 Plus 专享：每天自动备份，换电脑时登录即可恢复"}
          </p>
          <Link
            to="/settings/account"
            className={buttonVariants({ variant: "quiet", size: "sm" })}
            onClick={() => countTelemetry("plus.cloud_backup")}
          >
            {backup ? "续 Plus" : "开通 Plus"}
          </Link>
        </div>
      )}
      {other ? (
        <div className="flex items-center justify-between gap-4">
          <p className="text-sm">
            {copyText(other, "云端现在是")}
            {paused ? "，这台电脑不再自动备份" : replacing ? "，下次备份时换成这台电脑的数据" : "。"}
          </p>
          {paused && (
            <Button variant="quiet" size="sm" onClick={() => setDialog("replace")}>
              用这台电脑替换
            </Button>
          )}
        </div>
      ) : backup ? (
        <p className="text-sm">
          上次备份：{scheduledAt(status.lastBackupAt ?? backup.committedAt)} · 已用 {fileSize(backup.size)} / 30 MB
        </p>
      ) : (
        backingUp && <p className="text-sm">尚无备份</p>
      )}
      {failure && !paused && <FailureNote className="text-sm text-destructive" {...failure} />}
      {((backingUp && !paused) || backup) && (
        <div className="mt-1.5 flex flex-wrap gap-2">
          {backingUp && !paused && (
            <Button disabled={running} onClick={() => backUp.mutate()}>
              {running ? "正在备份…" : "立即备份"}
            </Button>
          )}
          {desktop && backup?.summary && (
            <Button variant="quiet" disabled={restore.isPending} onClick={() => restore.mutate()}>
              {restore.isPending ? "正在下载…" : "从云端恢复"}
            </Button>
          )}
          {backup && !outdated && (
            <Button variant="ghost" onClick={() => setDialog("delete")}>
              删除云端备份
            </Button>
          )}
        </div>
      )}
      {disable.error && (
        <FailureNote className="text-sm text-destructive" lead="未能关闭：" failure={failureOf(disable.error)} />
      )}
      <Prepared restore={restore} />
      {(dialog === "enable" || dialog === "replace") && (
        <EnableDialog
          replacing={dialog === "replace"}
          other={other}
          onClose={() => setDialog(null)}
          onEnabled={() => {
            setDialog(null);
            void askAgain();
            backUp.mutate();
          }}
        />
      )}
      {dialog === "delete" && (
        <DeleteDialog
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setDialog(null);
            void askAgain();
          }}
        />
      )}
    </>
  );
}

/** "云端现在是 MacBook Pro 在 10月28日 14:05 的备份（120 位导师、85 封邮件）". */
function copyText(copy: CloudBackupCopy, lead: string): string {
  const at = scheduledAt(copy.committedAt);
  if (copy.summary) {
    const { deviceName, mentorCount, emailCount } = copy.summary;
    return `${lead}${spaced(deviceName ?? "另一台电脑")}在 ${at} 的备份（${mentorCount} 位导师、${emailCount} 封邮件）`;
  }
  // Encrypted before a password reset.
  return `${lead}一份 ${at} 用旧密码加密的备份，现已无法解开`;
}

/** A computer's name between Chinese words, spaced where it starts or ends with a letter or digit. */
function spaced(name: string): string {
  return `${latin(name.at(0)) ? " " : ""}${name}${latin(name.at(-1)) ? " " : ""}`;
}

function latin(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9]/.test(c);
}

/**
 * Turning cloud backup on says what leaves the computer; replacing another computer's backup is
 * agreed to here as well.
 */
function EnableDialog({
  replacing,
  other,
  onClose,
  onEnabled,
}: {
  /** Already on, taking the cloud over from another computer. */
  replacing: boolean;
  other: CloudBackupCopy | null;
  onClose: () => void;
  onEnabled: () => void;
}) {
  const [found, setFound] = useState(other);
  const enable = useMutation({
    mutationFn: () => call("enableCloudBackup", { replace: found?.committedAt }),
    onSuccess: (result) => {
      if (result.kind === "enabled") onEnabled();
      else setFound(result.backup);
    },
  });
  const action = replacing ? "替换" : found ? "开启并替换" : "开启";
  return (
    <Dialog open {...formClose(false, enable.isPending, onClose)}>
      <DialogContent className="w-[480px]">
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            enable.mutate();
          }}
        >
          <DialogHeader>{replacing ? "用这台电脑替换云端备份" : "开启云端备份"}</DialogHeader>
          <DialogBody>
            <fieldset disabled={enable.isPending} className="flex min-w-0 flex-col gap-3.5 text-sm">
              {!replacing && (
                <>
                  <p>
                    每天把导师、邮件、模板和材料等数据加密后上传到官方服务器，数据有变化才上传。邮箱授权码、API
                    Key、整理时保存的网页和日志不上传。
                  </p>
                  <p>
                    备份钥匙由账号密码在这台电脑上算出，服务器无法读取备份。用邮箱验证码重置密码后，旧的备份将无法解开。
                  </p>
                </>
              )}
              {found && (
                <p className="text-warning">
                  {copyText(found, "云端已有")}，{replacing ? "替换后" : "开启后"}会换成这台电脑的数据
                </p>
              )}
            </fieldset>
          </DialogBody>
          <DialogFooter>
            <div className="grow text-sm text-destructive" role="alert">
              {enable.error && <FailureNote failure={failureOf(enable.error)} />}
            </div>
            <DialogClose render={<Button variant="ghost" />}>取消</DialogClose>
            <Button type="submit" disabled={enable.isPending}>
              {enable.isPending ? `正在${replacing ? "替换" : "开启"}…` : action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const remove = useMutation({ mutationFn: () => call("deleteCloudBackup", {}), onSuccess: onDeleted });
  return (
    <Dialog open {...formClose(false, remove.isPending, onClose)}>
      <DialogContent className="w-[420px]">
        <DialogHeader>删除云端备份</DialogHeader>
        <DialogBody>
          <p className="text-sm">删除后云端不再有备份，自动备份也会关闭。这台电脑上的数据不动。</p>
        </DialogBody>
        <DialogFooter>
          <div className="grow text-sm text-destructive" role="alert">
            {remove.error && <FailureNote failure={failureOf(remove.error)} />}
          </div>
          <DialogClose render={<Button variant="ghost" />}>取消</DialogClose>
          <Button disabled={remove.isPending} onClick={() => remove.mutate()}>
            {remove.isPending ? "正在删除…" : "删除"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Confirms replacing all the data with the backup checked, which restarts the app. */
function RestoreDialog({ info, onClose }: { info: RestoreInfo; onClose: () => void }) {
  const cancel = useMutation({ mutationFn: cancelRestore, onSuccess: onClose });
  const restore = useMutation({ mutationFn: () => restoreBackup(info.exportedAt) });
  const busy = cancel.isPending || restore.isPending;
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && cancel.mutate()}>
      <DialogContent>
        <DialogHeader>恢复备份</DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-4 text-sm">
            <p>
              这是 {scheduledAt(info.exportedAt)} 的备份，有 {info.mentorCount} 位导师、{info.emailCount} 封邮件。
            </p>
            <ul className="list-disc pl-5 leading-relaxed">
              <li>
                会替换这台电脑上现有的全部数据。替换前的数据先备份到
                <span className="break-all select-text">“{info.backupDirectory}”</span>。
              </li>
              <li>恢复后要重新登录账号，重新填写各个邮箱的授权码和模型的 API Key，填好之前不收发信。</li>
              <li>旧电脑上的应用请先从托盘或菜单栏的图标退出（只关窗口它还会在后台发信），免得同一封信发两次。</li>
              <li>
                备份里还没发出的邮件，恢复后先停着不发，因为备份之后可能已经发出。能在邮箱的“已发送”里找到的会自动标为已发出，其余的请核对后再继续。
              </li>
              <li>恢复后应用会自动重启。</li>
            </ul>
          </div>
        </DialogBody>
        <DialogFooter>
          <div className="grow text-sm text-destructive" role="alert">
            {(cancel.error ?? restore.error) && <FailureNote failure={failureOf(cancel.error ?? restore.error)} />}
          </div>
          <Button variant="ghost" disabled={busy} onClick={() => cancel.mutate()}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => restore.mutate()}>
            {restore.isPending ? "正在恢复…" : "恢复并重启"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
