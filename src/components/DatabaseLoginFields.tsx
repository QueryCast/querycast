import { DEFAULT_SSL_MODE, SSL_MODE_LABELS, SSL_MODES, type DatabaseLogin } from "../data/databaseLogin";
import { CONNECTION_INPUT, ConnectionField } from "./LiveConnectDialog";
import { Select } from "./ui/Select";

/** A saved login as its owner's browser sees it. */
export type SavedLogin = Omit<DatabaseLogin, "password">;
type LoginDraft = Omit<DatabaseLogin, "port"> & { port: string };

const SSL_OPTIONS = SSL_MODES.map((mode) => ({ value: mode, label: SSL_MODE_LABELS[mode] }));

export const readLogin = (raw: Record<string, unknown>, defaultPort: number): SavedLogin => ({
  host: String(raw.host ?? ""),
  port: typeof raw.port === "number" ? raw.port : defaultPort,
  database: String(raw.database ?? ""),
  user: String(raw.user ?? ""),
  sslmode: raw.sslmode === "disable" || raw.sslmode === "verify-full" ? raw.sslmode : "require",
});

export const loginDraft = (saved: SavedLogin | undefined, defaultPort: number): LoginDraft => ({
  host: saved?.host ?? "",
  port: String(saved?.port ?? defaultPort),
  database: saved?.database ?? "",
  user: saved?.user ?? "",
  password: "",
  sslmode: saved?.sslmode ?? DEFAULT_SSL_MODE,
});

export const isLoginComplete = ({ host, database, user }: LoginDraft) => Boolean(host.trim() && database.trim() && user.trim());

/** `keepsPassword`: a blank password keeps the stored one. */
export function DatabaseLoginFields({ idPrefix, login, onChange, keepsPassword, disabled }: {
  idPrefix: string;
  login: LoginDraft;
  onChange: (login: LoginDraft) => void;
  keepsPassword: boolean;
  disabled: boolean;
}) {
  const id = (name: string) => `${idPrefix}-${name}`;
  return (
    <>
      <div className="grid grid-cols-[1fr_6rem] gap-2">
        <ConnectionField id={id("host")} label="Host">
          <input id={id("host")} autoFocus disabled={disabled} value={login.host} onChange={(e) => onChange({ ...login, host: e.target.value })} placeholder="db.example.com" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
        </ConnectionField>
        <ConnectionField id={id("port")} label="Port">
          <input id={id("port")} disabled={disabled} value={login.port} onChange={(e) => onChange({ ...login, port: e.target.value })} inputMode="numeric" className={`${CONNECTION_INPUT} tabular-nums`} />
        </ConnectionField>
      </div>
      <ConnectionField id={id("database")} label="Database">
        <input id={id("database")} disabled={disabled} value={login.database} onChange={(e) => onChange({ ...login, database: e.target.value })} placeholder="analytics" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
      </ConnectionField>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <ConnectionField id={id("user")} label="User">
          <input id={id("user")} disabled={disabled} value={login.user} onChange={(e) => onChange({ ...login, user: e.target.value })} placeholder="report_reader" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
        </ConnectionField>
        <ConnectionField id={id("password")} label="Password">
          <input
            id={id("password")}
            type="password"
            disabled={disabled}
            value={login.password}
            onChange={(e) => onChange({ ...login, password: e.target.value })}
            placeholder={keepsPassword ? "Unchanged" : ""}
            autoComplete="new-password"
            className={CONNECTION_INPUT}
          />
        </ConnectionField>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-medium text-zinc-600">SSL</span>
        <Select ariaLabel="SSL" value={login.sslmode} options={SSL_OPTIONS} disabled={disabled} onChange={(sslmode) => onChange({ ...login, sslmode })} className="w-44" />
      </div>
    </>
  );
}
