import { useLayoutEffect, useRef, useState } from "react";
import type { AccountLoginAdapter, AccountLoginWsMessage, ProviderState } from "@acp/shared";
import { daemonApi, type DaemonConnection } from "@/api";
import { TerminalView } from "@/components/TerminalView";
import { Button } from "@/components/ui/button";
import { XIcon } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface AddAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  conn: DaemonConnection | null;
  providers: ProviderState[];
}

const adapters = ["claude-code", "codex-cli"] as const;
const names = { "claude-code": "Claude", "codex-cli": "Codex" };

type Step =
  | { kind: "choose" }
  | { kind: "login"; loginWsUrl: string; label: string; status: "running" | "verifying" }
  | { kind: "done"; label: string; warning?: string }
  | { kind: "error"; error: string };

export function AddAccountDialog({ open, onOpenChange, conn, providers }: AddAccountDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md" showCloseButton={false}>
        <AccountSignIn open={open} conn={conn} providers={providers} close={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function AccountSignIn({ open, conn, providers, close }: {
  open: boolean;
  conn: DaemonConnection | null;
  providers: ProviderState[];
  close: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: "choose" });
  const [adapter, setAdapter] = useState<AccountLoginAdapter>("claude-code");
  const [customName, setCustomName] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const loginIdRef = useRef<{ id: string; conn: DaemonConnection } | null>(null);
  const closed = useRef(false);
  const count = providers.filter((provider) => provider.adapter === adapter).length;
  const label = customName ?? `${names[adapter]} ${count + 1}`;

  function cancelActive() {
    const active = loginIdRef.current;
    loginIdRef.current = null;
    if (active) void daemonApi.cancelAccountLogin(active.conn, active.id).catch(() => {});
  }

  useLayoutEffect(() => {
    if (!open) return;
    closed.current = false;
    return () => {
      closed.current = true;
      cancelActive();
    };
  }, [open]);

  async function start() {
    if (!conn || !label.trim() || starting) return;
    setStarting(true);
    try {
      const login = await daemonApi.startAccountLogin(conn, { adapter, label: label.trim() });
      loginIdRef.current = { id: login.loginId, conn };
      if (closed.current) return cancelActive();
      const url = new URL(conn.wsUrl);
      url.pathname = "/ws/account-login";
      url.search = new URLSearchParams({ loginId: login.loginId, token: conn.token }).toString();
      setStep({ kind: "login", loginWsUrl: url.toString(), label: login.label, status: "running" });
    } catch (error) {
      cancelActive();
      if (!closed.current) {
        setStep({ kind: "error", error: error instanceof Error ? error.message : "Could not start sign-in." });
      }
    } finally {
      if (!closed.current) setStarting(false);
    }
  }

  function handleWsMessage(msg: AccountLoginWsMessage) {
    if (step.kind !== "login" || msg.type !== "status" || !loginIdRef.current) return;
    if (msg.status === "running" || msg.status === "verifying") {
      setStep({ ...step, status: msg.status });
      return;
    }
    loginIdRef.current = null;
    if (msg.status === "succeeded") {
      setStep({ kind: "done", label: msg.account?.label ?? step.label, warning: msg.warning });
    } else {
      setStep({ kind: "error", error: msg.error || (msg.status === "cancelled" ? "Sign-in cancelled." : "Sign-in failed.") });
    }
  }

  function handleWsClose() {
    if (!loginIdRef.current) return;
    cancelActive();
    setStep({ kind: "error", error: "Lost connection to the background service. Try again." });
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add an AI account</DialogTitle>
        <DialogDescription aria-live="polite">
          {step.kind === "choose" && "This opens a separate sign-in in your browser and keeps your existing accounts untouched."}
          {step.kind === "login" && (step.status === "running" ? "Complete the sign-in in your browser." : "Checking sign-in...")}
          {step.kind === "done" && <>Added {step.label}.</>}
          {step.kind === "error" && "Could not add the account."}
        </DialogDescription>
      </DialogHeader>
      {step.kind === "choose" && (
        <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void start(); }}>
          <div className="flex gap-2">
            {adapters.map((id) => (
              <Button key={id} type="button" aria-pressed={adapter === id} disabled={starting}
                variant={adapter === id ? "default" : "outline"} onClick={() => setAdapter(id)}>
                {names[id]}
              </Button>
            ))}
          </div>
          <label className="grid gap-2">
            Account name
            <input aria-label="Account name" value={label} maxLength={60} disabled={starting}
              onChange={(event) => setCustomName(event.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          </label>
          <Button type="submit" disabled={!conn || !label.trim() || starting}>Continue to sign in</Button>
        </form>
      )}
      {step.kind === "login" && (
        <>
          <TerminalView wsUrl={step.loginWsUrl} protocol="json" onMessage={handleWsMessage} onClose={handleWsClose} className="h-64" />
          <Button variant="outline" onClick={() => { cancelActive(); close(); }}>Cancel</Button>
        </>
      )}
      {step.kind === "done" && (
        <>
          {step.warning && <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-200">{step.warning}</div>}
          <Button onClick={close}>Done</Button>
        </>
      )}
      {step.kind === "error" && (
        <>
          <div role="alert" className="break-words rounded-md border border-destructive/40 p-3 text-destructive">{step.error}</div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={close}>Close</Button>
            <Button onClick={() => setStep({ kind: "choose" })}>Try again</Button>
          </div>
        </>
      )}
      {step.kind !== "error" && (
        <DialogClose asChild>
          <Button variant="ghost" size="icon-sm" className="absolute top-2 right-2" aria-label="Close"><XIcon /></Button>
        </DialogClose>
      )}
    </>
  );
}
