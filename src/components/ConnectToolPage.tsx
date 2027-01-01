import { useEffect, useEffectEvent, useState } from "react";
import { answerConnectRequest, askingTool, type ConnectRequest } from "../app/aiConnections";
import { accountEmail, googleConnectionDeps } from "../app/library";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { Alert, SignInCard, useLeavingAction } from "./SignInPage";
import { Button } from "./ui/Button";
import { Icon, type IconName } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

const deps = googleConnectionDeps();

const TERMS: { icon: IconName; text: string }[] = [
  { icon: "check", text: "See and edit every report you can edit, and make new ones" },
  { icon: "check", text: "Ask questions of the data in them, including BigQuery and Postgres sources, on your connections" },
  { icon: "x", text: "Not share or delete reports, or connect new data" },
];

/** Where an AI tool's sign-in leads: the person says whether it may act for them. */
export function ConnectToolPage({ request }: { request: ConnectRequest | null }) {
  const [tool, setTool] = useState<string | null>(null);
  const [answer, setAnswer] = useState<"allow" | "cancel" | null>(null);
  const load = useAsyncAction();
  const { busy, error, leave } = useLeavingAction({ showCause: true });
  const loadName = useEffectEvent(() => {
    if (request) void load.run(async () => setTool(await askingTool(deps, request)));
  });
  useEffect(() => loadName(), []);

  if (!request) {
    return (
      <SignInCard title="Connect an AI tool" subtitle="This page opens from your AI tool.">
        <Alert tone="error" title="This link is incomplete" detail="Start connecting again in your AI tool." />
      </SignInCard>
    );
  }
  if (!tool) {
    return (
      <SignInCard title="Connect an AI tool" subtitle={load.outcome ? "Something went wrong." : "Checking which tool is asking…"}>
        {load.outcome ? <Alert tone="error" title={load.outcome.message} /> : <Spinner size={16} className="mt-6 text-primary" />}
      </SignInCard>
    );
  }
  const reply = (accept: boolean) => {
    setAnswer(accept ? "allow" : "cancel");
    leave(async () => window.location.assign(await answerConnectRequest(deps, request, accept)), "Couldn't connect the tool.");
  };
  const email = accountEmail();
  return (
    <SignInCard
      title={`Connect ${tool}?`}
      subtitle={
        <>
          It will act for you{email ? <> as <span className="font-medium break-words text-foreground">{email}</span></> : null} and return to{" "}
          <span className="font-medium break-all text-foreground">{request.returnsTo}</span>.
        </>
      }
    >
      <ul className="mt-6 flex flex-col gap-2.5 text-sm text-secondary-foreground">
        {TERMS.map(({ icon, text }) => (
          <li key={text} className="flex items-start gap-2.5">
            <Icon name={icon} size={16} className={`mt-0.5 shrink-0 ${icon === "check" ? "text-primary" : "text-muted-foreground"}`} />
            {text}
          </li>
        ))}
      </ul>
      <p className="mt-5 text-[13px] leading-5 text-pretty text-muted-foreground">
        What the tool reads is sent to the company that runs it. Continue only if you started this yourself and know that company. You can disconnect it any time
        in AI connections.
      </p>
      {error && <Alert tone="error" title={error} />}
      <div className="mt-6 flex flex-col gap-2.5">
        <Button variant="primary" size="2xl" className="w-full" disabled={busy} aria-busy={(busy && answer === "allow") || undefined} onClick={() => reply(true)}>
          {busy && answer === "allow" && <Spinner size={14} className="shrink-0" />}
          {busy && answer === "allow" ? "Connecting…" : "Connect"}
        </Button>
        <Button variant="secondary" size="2xl" className="w-full" disabled={busy} aria-busy={(busy && answer === "cancel") || undefined} onClick={() => reply(false)}>
          {busy && answer === "cancel" && <Spinner size={14} className="shrink-0" />}
          {busy && answer === "cancel" ? "Cancelling…" : "Cancel"}
        </Button>
      </div>
    </SignInCard>
  );
}
