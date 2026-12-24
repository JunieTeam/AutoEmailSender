import { useMutation, type UseMutationResult, useQuery } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useRef, useState } from "react";
import { call, failureOf } from "@/api/call";
import { callQuery } from "@/api/query";
import { FailureNote } from "@/components/failure";
import type { Mailbox, MailboxTest, NewMailbox, Provider, RecognizedMailbox, Security, Server } from "@/api/types";
import { Button } from "@/components/ui/button";
import { formClose, Field, TestResult } from "@/components/form";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogBody, DialogClose, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NumberField, U16, U32 } from "@/components/ui/number-field";
import { Select } from "@/components/ui/select";

/** The provider table from the core; it never changes while the app runs. */
export function useProviders() {
  return useQuery({ ...callQuery("listProviders"), staleTime: "static" });
}

const CUSTOM = "custom";

const BLANK_SERVERS: Pick<NewMailbox, "smtp" | "imap"> = {
  smtp: { host: "", port: 465, security: "tls" },
  imap: { host: "", port: 993, security: "tls" },
};

// docs/ui.md#设置: a new mailbox starts at 50 emails a day, at least a minute apart.
const EMPTY: NewMailbox = {
  address: "",
  senderName: "",
  provider: "",
  ...BLANK_SERVERS,
  dailyLimit: 50,
  minIntervalS: 60,
  secret: "",
};

function sameHost(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function formOf(m: Mailbox): NewMailbox {
  return {
    address: m.address,
    senderName: m.senderName,
    provider: m.provider,
    smtp: m.smtp,
    imap: m.imap,
    dailyLimit: m.dailyLimit,
    minIntervalS: m.minIntervalS,
    secret: "",
  };
}

/** The domain of an address, full-width as Chinese input methods type it or not; none before its "@". */
function domainOf(typed: string): string | undefined {
  const address = typed.normalize("NFKC");
  const at = address.lastIndexOf("@");
  return at === -1
    ? undefined
    : address
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/** Switches the form to a provider, with its servers. */
function withProvider(form: NewMailbox, p: Provider): NewMailbox {
  return p.setup.kind === "password"
    ? { ...form, provider: p.id, smtp: p.setup.smtp, imap: p.setup.imap }
    : { ...form, provider: p.id };
}

/** Whether the form still holds what was recognized, which the user may have changed since. */
function holds(form: NewMailbox, found: RecognizedMailbox): boolean {
  return found.kind === "provider"
    ? form.provider === found.id
    : form.provider === CUSTOM && form.smtp.host === found.smtp.host && form.imap.host === found.imap.host;
}

/**
 * Adding or editing a mailbox (docs/ui.md#设置). The provider follows the address; that of a school or
 * company is recognized by its domain, or else picked, or its servers filled in. Mounted while open.
 */
export function MailboxDialog(props: DialogProps) {
  const profile = useQuery({
    ...callQuery("getProfile"),
    enabled: !props.mailbox,
  });
  if (props.mailbox) return <MailboxForm {...props} initial={formOf(props.mailbox)} />;
  // A new mailbox sends under the user's own name unless they write another.
  if (!profile.data) return null;
  return <MailboxForm {...props} initial={{ ...EMPTY, senderName: profile.data.name ?? "" }} />;
}

type DialogProps = {
  mailbox: Mailbox | null;
  providers: Provider[];
  /** After saving, before closing. */
  onSaved?: () => void;
  onClose: () => void;
};

function MailboxForm({ mailbox, providers, onSaved, onClose, initial }: DialogProps & { initial: NewMailbox }) {
  const [form, setForm] = useState(initial);
  const [serversOpen, setServersOpen] = useState(initial.provider === CUSTOM);
  const save = useMutation({
    mutationFn: (f: NewMailbox) => (mailbox ? call("updateMailbox", { ...f, id: mailbox.id }) : call("addMailbox", f)),
  });
  // For a domain in the variables; what it finds goes in the form, and out again with the domain.
  const recognition = useMutation({
    mutationFn: (domain: string) => call("recognizeMailbox", { address: `@${domain}` }),
    onSuccess: (found, domain) =>
      setForm((f) => (found && f.provider === "" && domainOf(f.address) === domain ? recognized(f, found) : f)),
  });
  const sending = useMutation({ mutationFn: (t: MailboxTest) => call("testSending", t) });
  const receiving = useMutation({ mutationFn: (t: MailboxTest) => call("testReceiving", t) });
  const addressRef = useRef<HTMLInputElement>(null);

  const provider = providers.find((p) => p.id === form.provider);
  const setup = provider?.setup;
  const usable = form.provider === CUSTOM || setup?.kind === "password";
  // The core only uses the saved secret with the servers it was saved for, as it compares them.
  const secretSaved =
    mailbox !== null &&
    !mailbox.needsSecret &&
    sameHost(form.smtp.host, mailbox.smtp.host) &&
    sameHost(form.imap.host, mailbox.imap.host);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  // NaN where a number field gives no number; those it gives are in the range the core takes.
  const numbers = [form.dailyLimit, form.minIntervalS, form.smtp.port, form.imap.port].every((n) => !Number.isNaN(n));
  const complete =
    usable &&
    numbers &&
    form.address.trim() !== "" &&
    form.senderName.trim() !== "" &&
    (secretSaved || form.secret.trim() !== "");

  /** Changes the form; earlier test results no longer apply. */
  function edit(next: NewMailbox) {
    setForm(next);
    sending.reset();
    receiving.reset();
  }

  function recognized(f: NewMailbox, found: RecognizedMailbox): NewMailbox {
    if (found.kind === "servers") return { ...f, provider: CUSTOM, smtp: found.smtp, imap: found.imap };
    const hosting = providers.find((p) => p.id === found.id);
    return hosting ? withProvider(f, hosting) : f;
  }

  function editAddress(address: string) {
    const domain = domainOf(address);
    const found = providers.find((p) => domain !== undefined && p.domains.includes(domain));
    if (found) {
      edit(found.id === form.provider ? { ...form, address } : withProvider({ ...form, address }, found));
    } else if (
      provider?.domains.length ||
      (recognition.data && domain !== recognition.variables && holds(form, recognition.data))
    ) {
      // The address has left the provider that served it, or the domain recognized.
      edit({ ...form, address, provider: "", ...BLANK_SERVERS });
      recognition.reset();
    } else {
      edit({ ...form, address });
    }
  }

  /** Servers changed by hand are the user's own: neither what is recognized nor another domain replaces them. */
  function editServer(change: Partial<Pick<NewMailbox, "smtp" | "imap">>) {
    recognition.reset();
    edit({ ...form, ...change, provider: form.provider || CUSTOM });
  }

  function leaveAddress() {
    const domain = domainOf(form.address);
    if (form.provider === "" && domain?.includes(".") && domain !== recognition.variables) recognition.mutate(domain);
  }

  function test() {
    const input = { ...form, id: mailbox?.id };
    sending.mutate(input);
    receiving.mutate(input);
  }

  const pending = save.isPending || sending.isPending || receiving.isPending;
  const [unsent, unread] = [sending, receiving].map((m) => m.error && failureOf(m.error));
  // One wrong password fails both for one reason, which reads better said once.
  const alike = !!unsent && unsent.message === unread?.message && unsent.details === unread.details;
  return (
    <Dialog open {...formClose(dirty, save.isPending, onClose)}>
      <DialogContent initialFocus={addressRef}>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            // Once the list behind shows it.
            save.mutate(form, {
              onSuccess: () => {
                onSaved?.();
                onClose();
              },
            });
          }}
        >
          <DialogHeader>{mailbox ? "编辑邮箱" : "添加邮箱"}</DialogHeader>
          <DialogBody>
            <fieldset disabled={save.isPending} className="flex min-w-0 flex-col gap-3.5">
              <Field label="邮箱地址" id="mailbox-address">
                <Input
                  ref={addressRef}
                  id="mailbox-address"
                  // Not type="email": the browser would reject full-width input the core normalizes.
                  inputMode="email"
                  autoComplete="off"
                  spellCheck={false}
                  value={form.address}
                  onChange={(e) => editAddress(e.target.value)}
                  onBlur={leaveAddress}
                />
              </Field>
              <ProviderField
                form={form}
                providers={providers}
                recognition={recognition}
                onChange={(p) => {
                  if (p === CUSTOM) setServersOpen(true);
                  edit(p === CUSTOM ? { ...form, provider: CUSTOM } : withProvider(form, p));
                }}
              />
              {setup?.kind === "unsupported" ? (
                <p className="rounded-md bg-muted px-3.5 py-3 text-sm">{setup.reason}</p>
              ) : (
                <>
                  <Field label="发件人名称" id="mailbox-sender">
                    <Input
                      id="mailbox-sender"
                      autoComplete="off"
                      value={form.senderName}
                      onChange={(e) => edit({ ...form, senderName: e.target.value })}
                    />
                  </Field>
                  <Field label={setup?.kind === "password" ? setup.secret : "密码或授权码"} id="mailbox-secret">
                    <Input
                      id="mailbox-secret"
                      type="password"
                      autoComplete="off"
                      placeholder={
                        secretSaved ? "留空则不修改" : mailbox?.needsSecret ? "从备份恢复后需要重新填写" : undefined
                      }
                      value={form.secret}
                      onChange={(e) => edit({ ...form, secret: e.target.value })}
                    />
                    {form.provider === CUSTOM && (
                      <p className="mt-1.5 text-sm text-muted-foreground">
                        一般是网页版邮箱的登录密码。学校或公司要求用客户端专用密码的，在网页版邮箱的设置里生成。
                      </p>
                    )}
                  </Field>
                  {setup?.kind === "password" && (
                    <div className="rounded-md bg-muted px-3.5 py-3 text-sm">
                      <p className="font-medium">怎么获取{setup.secret}</p>
                      <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-muted-foreground">
                        {setup.steps.map((s) => (
                          <li key={s}>{s}</li>
                        ))}
                      </ol>
                      <button type="button" className="mt-2 link" onClick={() => void openUrl(setup.url)}>
                        打开网页
                      </button>
                    </div>
                  )}
                  <Field label="发信限制" id="mailbox-daily">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      每天最多发
                      <NumberField
                        id="mailbox-daily"
                        min={1}
                        max={U32}
                        className="w-16"
                        aria-invalid={Number.isNaN(form.dailyLimit)}
                        value={Number.isNaN(form.dailyLimit) ? null : form.dailyLimit}
                        onValueChange={(v) => edit({ ...form, dailyLimit: v ?? NaN })}
                      />
                      封，两封至少隔
                      <NumberField
                        aria-label="两封之间至少隔几秒"
                        min={0}
                        max={U32}
                        className="w-16"
                        aria-invalid={Number.isNaN(form.minIntervalS)}
                        value={Number.isNaN(form.minIntervalS) ? null : form.minIntervalS}
                        onValueChange={(v) => edit({ ...form, minIntervalS: v ?? NaN })}
                      />
                      秒
                    </div>
                  </Field>
                  <Collapsible open={serversOpen} onOpenChange={setServersOpen}>
                    <CollapsibleTrigger className="text-sm">服务器设置</CollapsibleTrigger>
                    <CollapsibleContent className="flex flex-col gap-3.5 pt-3">
                      <ServerFields
                        label="发信（SMTP）"
                        id="mailbox-smtp"
                        server={form.smtp}
                        onChange={(smtp) => editServer({ smtp })}
                      />
                      <ServerFields
                        label="收信（IMAP）"
                        id="mailbox-imap"
                        server={form.imap}
                        onChange={(imap) => editServer({ imap })}
                      />
                    </CollapsibleContent>
                  </Collapsible>
                </>
              )}
            </fieldset>
          </DialogBody>
          {(sending.status !== "idle" || receiving.status !== "idle") && (
            <div className="flex flex-col gap-1.5 px-6 pt-3 text-sm phone:px-4" aria-live="polite">
              <TestResult label={alike ? "发信和收信" : "发信"} mutation={sending} />
              {!alike && <TestResult label="收信" mutation={receiving} />}
            </div>
          )}
          {mailbox !== null && mailbox.cloudEmails > 0 && dirty && (
            <p className="px-6 pt-3 text-sm text-muted-foreground phone:px-4">
              {form.address.trim() === mailbox.address
                ? `已交给云端的 ${mailbox.cloudEmails} 封将改用新的设置发出`
                : `有 ${mailbox.cloudEmails} 封已交给云端的邮件从这个邮箱发出，要改地址，请先把它们撤回到本地`}
            </p>
          )}
          <DialogFooter>
            <div className="grow text-sm text-destructive" role="alert">
              {save.isError && <FailureNote failure={failureOf(save.error)} />}
            </div>
            <Button type="button" variant="quiet" disabled={pending || !complete} onClick={test}>
              测试连接
            </Button>
            <DialogClose render={<Button variant="ghost" />}>取消</DialogClose>
            <Button type="submit" disabled={save.isPending || !complete}>
              {mailbox ? "保存" : "添加"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The provider serving the address, or a choice of hosted ones and filling in the servers. */
function ProviderField({
  form,
  providers,
  recognition,
  onChange,
}: {
  form: NewMailbox;
  providers: Provider[];
  recognition: UseMutationResult<RecognizedMailbox | null, Error, string>;
  onChange: (provider: Provider | typeof CUSTOM) => void;
}) {
  const serving = providers.find((p) => p.id === form.provider && p.domains.length > 0);
  if (serving) {
    return (
      <Field label="服务商" id="mailbox-provider">
        <p id="mailbox-provider" className="text-sm">
          {serving.name}
        </p>
      </Field>
    );
  }
  if (domainOf(form.address) === undefined) return null;
  const hosted = providers.filter((p) => p.domains.length === 0);
  return (
    <Field label="服务商" id="mailbox-provider">
      <Select
        id="mailbox-provider"
        value={form.provider}
        placeholder="选择服务商"
        options={[...hosted.map((p) => [p.id, p.name] as const), [CUSTOM, "其他（自己填服务器）"] as const]}
        onChange={(id) => onChange(hosted.find((h) => h.id === id) ?? CUSTOM)}
      />
      <p className="mt-1.5 text-sm text-muted-foreground empty:hidden" aria-live="polite">
        {providerNote(form, recognition)}
      </p>
    </Field>
  );
}

function providerNote(
  form: NewMailbox,
  { isPending, data, variables }: UseMutationResult<RecognizedMailbox | null, Error, string>,
): string | null {
  if (form.provider === "") {
    if (isPending) return "正在识别服务商…";
    return data === undefined
      ? null
      : "未能识别这个邮箱的服务商。学校和公司的邮箱用的是腾讯、网易或阿里企业邮的，选对应的一项；都不是的选“其他”，在服务器设置里填写。";
  }
  if (!data || domainOf(form.address) !== variables || !holds(form, data)) return null;
  return data.kind === "provider"
    ? "按邮箱的域名识别，不对时可以改选"
    : "已找到这个邮箱的服务器，填好密码后可以测试连接";
}

const SECURITY: [Security, string][] = [
  ["tls", "SSL/TLS"],
  ["starttls", "STARTTLS"],
];

function ServerFields({
  label,
  id,
  server,
  onChange,
}: {
  label: string;
  id: string;
  server: Server;
  onChange: (server: Server) => void;
}) {
  return (
    <fieldset className="grid min-w-0 grid-cols-[minmax(0,1fr)_88px_120px] gap-2 phone:grid-cols-[minmax(0,1fr)_80px]">
      <legend className="mb-1.5 text-sm text-muted-foreground">{label}</legend>
      <Input
        id={id}
        aria-label={`${label}服务器`}
        placeholder="服务器地址"
        spellCheck={false}
        value={server.host}
        onChange={(e) => onChange({ ...server, host: e.target.value })}
      />
      <NumberField
        aria-label={`${label}端口`}
        min={1}
        max={U16}
        aria-invalid={Number.isNaN(server.port)}
        value={Number.isNaN(server.port) ? null : server.port}
        onValueChange={(port) => onChange({ ...server, port: port ?? NaN })}
      />
      <Select
        aria-label={`${label}加密方式`}
        className="phone:col-span-full"
        value={server.security}
        options={SECURITY}
        onChange={(security) => onChange({ ...server, security })}
      />
    </fieldset>
  );
}
