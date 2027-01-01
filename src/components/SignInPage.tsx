import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { setPassword, signInWithPassword, signInWithProvider, signOut, type SignInProvider } from "../app/authClient";
import type { ServerSignIn } from "../app/serverConfig";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { Button } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

export function SignInCard({ title, subtitle, children }: { title: string; subtitle: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center border-b border-border-subtle bg-background">
        <div className="mx-auto flex w-full max-w-4xl items-center px-4 sm:px-6">
          <img src="/wordmark.svg" alt="QueryCast" className="h-7 w-auto" />
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center px-5 pt-10 pb-20 sm:px-6">
        <h1 className="text-[28px] leading-[1.12] font-semibold tracking-[-0.03em] text-foreground text-balance">{title}</h1>
        <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground text-pretty">{subtitle}</p>
        {children}
      </main>
    </div>
  );
}

const ALERT_TONES = {
  error: { colours: "border-red-200 bg-red-50 text-red-800", icon: "warning" },
  warning: { colours: "border-amber-200 bg-amber-50 text-amber-800", icon: "lock" },
  success: { colours: "border-emerald-200 bg-emerald-50 text-emerald-800", icon: "check" },
} as const;

export function Alert({ tone, title, detail }: { tone: keyof typeof ALERT_TONES; title: string; detail?: ReactNode }) {
  const { colours, icon } = ALERT_TONES[tone];
  return (
    <div role={tone === "success" ? "status" : "alert"} className={`mt-6 flex items-start gap-2 rounded-lg border p-3 text-[13px] leading-[18px] ${colours}`}>
      <Icon name={icon} size={16} className="mt-px shrink-0" />
      <div>
        <span className="block font-semibold">{title}</span>
        {detail && <span className="mt-0.5 block opacity-90">{detail}</span>}
      </div>
    </div>
  );
}

// The button stays busy until the browser leaves, and comes back to life if the person returns with the back button.
export function useLeavingAction({ showCause = false }: { showCause?: boolean } = {}) {
  const action = useAsyncAction();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);
  const leave = (fn: () => Promise<void>, failure: string) =>
    void action.run(
      async () => {
        await fn();
        setLeaving(true);
      },
      {
        formatError: (err) => {
          // The message stays plain for the person; the cause goes to the console for whoever has to fix it.
          console.error(failure, err);
          return showCause && err instanceof Error && err.message ? err.message : failure;
        },
      },
    );
  return { busy: action.running || leaving, error: action.outcome?.kind === "error" ? action.outcome.message : null, leave };
}

const INPUT_CLASS =
  "block h-11 w-full rounded-lg border border-border-strong bg-background px-3.5 text-sm text-foreground outline-none transition-[border-color,box-shadow] duration-200 hover:border-ghost-foreground focus:border-ring focus:ring-3 focus:ring-primary-soft aria-invalid:border-invalid-border motion-reduce:transition-none";
const LABEL_CLASS = "mb-2 block text-sm font-medium text-secondary-foreground";

function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true" className="shrink-0">
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.1 24.6c0-1.6-.1-3.1-.4-4.6H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17z" />
      <path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.7l7.9-6.1z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.6-4.2-13.5-10l-7.9 6.1C6.6 42.6 14.6 48 24 48z" />
    </svg>
  );
}

function MicrosoftMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 21 21" aria-hidden="true" className="shrink-0">
      <rect x="1" y="1" width="9" height="9" fill="#F25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
      <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
      <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
    </svg>
  );
}

const PROVIDERS: { id: SignInProvider; label: string; mark: () => ReactNode }[] = [
  { id: "google", label: "Continue with Google", mark: () => <GoogleMark /> },
  { id: "microsoft", label: "Continue with Microsoft", mark: () => <MicrosoftMark /> },
  { id: "oidc", label: "Continue with single sign-on", mark: () => <Icon name="lock" size={16} className="shrink-0 text-zinc-500" /> },
];

function ProviderButtons({ methods }: { methods: ServerSignIn }) {
  const { busy, error, leave } = useLeavingAction();
  const [chosen, setChosen] = useState<SignInProvider | null>(null);
  const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const offered = PROVIDERS.filter((provider) => methods[provider.id]);
  if (offered.length === 0) return null;
  return (
    <div className="mt-7 flex flex-col gap-2.5">
      {error && <Alert tone="error" title={error} detail="Check your connection and try again." />}
      {offered.map((provider) => {
        const leaving = busy && chosen === provider.id;
        return (
          <Button
            key={provider.id}
            variant="secondary"
            size="2xl"
            className="w-full"
            disabled={busy}
            aria-busy={leaving || undefined}
            onClick={() => {
              setChosen(provider.id);
              leave(() => signInWithProvider(provider.id, here), "Couldn't start signing in.");
            }}
          >
            {leaving ? <Spinner size={14} className="shrink-0 text-indigo-600" /> : provider.mark()}
            {leaving ? "Redirecting…" : provider.label}
          </Button>
        );
      })}
    </div>
  );
}

function PasswordForm() {
  const action = useAsyncAction();
  const [refused, setRefused] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const busy = action.running || signedIn;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void action.run(
      async () => {
        const problem = await signInWithPassword(String(form.get("email") ?? ""), String(form.get("password") ?? ""));
        setRefused(problem);
        if (problem) return;
        setSignedIn(true);
        window.location.reload();
      },
      {
        formatError: (err) => {
          console.error("Couldn't sign in.", err);
          return "Couldn't reach the server.";
        },
      },
    );
  };
  const failed = refused ?? (action.outcome?.kind === "error" ? action.outcome.message : null);
  return (
    <form className="mt-7" onSubmit={submit}>
      {failed && (
        <div id="signin-error" className="-mt-2 mb-4">
          <Alert tone="error" title={failed} />
        </div>
      )}
      <label htmlFor="signin-email" className={LABEL_CLASS}>
        Email
      </label>
      <input id="signin-email" name="email" type="email" autoComplete="username" required autoFocus className={INPUT_CLASS} />
      <label htmlFor="signin-password" className={`${LABEL_CLASS} mt-4`}>
        Password
      </label>
      <input
        id="signin-password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        aria-invalid={refused ? true : undefined}
        aria-describedby={failed ? "signin-error" : undefined}
        className={INPUT_CLASS}
      />
      <Button type="submit" variant="primary" size="2xl" className="mt-6 w-full" disabled={busy} aria-busy={busy || undefined}>
        {busy ? <Spinner size={14} className="shrink-0" /> : null}
        {busy ? "Signing in…" : "Sign in"}
      </Button>
      <p className="mt-3 text-center text-xs text-zinc-500">Forgot your password? Ask whoever runs this server for a new link.</p>
    </form>
  );
}

export function SignInPage({
  methods,
  error,
  editing,
  connecting = false,
  accountDeleted = false,
}: {
  methods: ServerSignIn;
  error?: string;
  editing?: string;
  /** An AI tool's sign-in led here. */
  connecting?: boolean;
  accountDeleted?: boolean;
}) {
  const subtitle =
    connecting ? (
      "Then choose whether to connect your AI tool."
    ) : editing === undefined ? (
      "Open your reports."
    ) : (
      <>
        Someone shared <span className="font-medium text-foreground">{editing}</span> with you. Sign in to edit it.
      </>
    );
  const both = methods.password && (methods.google || methods.microsoft || methods.oidc);
  return (
    <SignInCard title={editing === undefined ? "Sign in" : "Sign in to edit"} subtitle={subtitle}>
      {accountDeleted && <Alert tone="success" title="Your account was deleted" detail="Your workspace, its reports and their share links are gone." />}
      {error && <Alert tone="error" title={error} />}
      <ProviderButtons methods={methods} />
      {both && (
        <div className="mt-6 flex items-center gap-3 text-xs text-subtle-foreground" role="separator">
          <span className="h-px flex-1 bg-border" />
          or
          <span className="h-px flex-1 bg-border" />
        </div>
      )}
      {methods.password && <PasswordForm />}
    </SignInCard>
  );
}

/** Where the link from `querycast user add` or `reset-password` leads. The token is in the fragment, never sent in a URL. */
export function SetPasswordPage() {
  const action = useAsyncAction();
  const [token] = useState(() => window.location.hash.slice(1));
  const [refused, setRefused] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    // Keeps the token out of the history and of anything the page shares from here on.
    if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  if (!token) {
    return (
      <SignInCard title="Set your password" subtitle="This page needs the link you were sent.">
        <Alert tone="error" title="This link is incomplete" detail="Open the whole link you were sent, or ask whoever runs this server for a new one." />
      </SignInCard>
    );
  }
  if (done) {
    return (
      <SignInCard title="Password set" subtitle="Sign in with your email address and new password.">
        <Button variant="primary" size="2xl" className="mt-6 w-full" onClick={() => window.location.assign("/")}>
          Continue to sign in
        </Button>
      </SignInCard>
    );
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void action.run(
      async () => {
        const problem = await setPassword(token, String(form.get("password") ?? ""));
        setRefused(problem);
        if (!problem) setDone(true);
      },
      {
        formatError: (err) => {
          console.error("Couldn't set the password.", err);
          return "Couldn't reach the server.";
        },
      },
    );
  };
  const failed = refused ?? (action.outcome?.kind === "error" ? action.outcome.message : null);
  return (
    <SignInCard title="Set your password" subtitle="Choose a password for your QueryCast account.">
      <form className="mt-6" onSubmit={submit}>
        {failed && (
          <div id="password-error" className="-mt-2 mb-4">
            <Alert tone="error" title={failed} />
          </div>
        )}
        <label htmlFor="new-password" className={LABEL_CLASS}>
          New password
        </label>
        <input
          id="new-password"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={128}
          required
          autoFocus
          aria-invalid={refused ? true : undefined}
          aria-describedby={failed ? "password-error" : "password-hint"}
          className={INPUT_CLASS}
        />
        <p id="password-hint" className="mt-2 text-xs text-zinc-500">
          At least 8 characters.
        </p>
        <Button type="submit" variant="primary" size="2xl" className="mt-6 w-full" disabled={action.running} aria-busy={action.running || undefined}>
          {action.running ? <Spinner size={14} className="shrink-0" /> : null}
          {action.running ? "Setting password…" : "Set password"}
        </Button>
      </form>
    </SignInCard>
  );
}

export function NotAllowedPage({ email }: { email: string | null }) {
  const { busy, error: failed, leave } = useLeavingAction();
  return (
    <SignInCard
      title="Can't open QueryCast"
      subtitle={email ? <>You're signed in as <span className="font-medium text-foreground">{email}</span>.</> : "You're signed in."}
    >
      <Alert
        tone="warning"
        title="Your account isn't allowed on this server"
        detail="Ask whoever runs this server to add your email address, or sign in with a different account."
      />
      {failed && <Alert tone="error" title={failed} />}
      <Button
        variant="secondary"
        size="2xl"
        className="mt-6 w-full"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => leave(() => signOut(), "Couldn't sign out. Try again.")}
      >
        {busy ? <Spinner size={14} className="shrink-0 text-indigo-600" /> : <Icon name="logOut" size={14} className="shrink-0" />}
        {busy ? "Signing out…" : "Use a different account"}
      </Button>
    </SignInCard>
  );
}
