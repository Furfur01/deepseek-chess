import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";

import { ApiError, api, type LanAccessStatus } from "../api";

type GateState = "checking" | "pairing" | "offline" | "allowed";
type GateTheme = "sea" | "night" | "manga";

function savedTheme(): GateTheme {
  try {
    const value = window.localStorage.getItem("ds-companion-theme");
    return value === "night" || value === "manga" ? value : "sea";
  } catch {
    return "sea";
  }
}

export function lanPairingErrorMessage(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return "没有连接到主机。请确认主机程序仍在运行，并检查两台设备是否在同一网络。";
}

export function gateStateFor(status: LanAccessStatus): "allowed" | "pairing" {
  return !status.required || status.paired ? "allowed" : "pairing";
}

type LanPairingScreenProps = {
  mode: Exclude<GateState, "allowed">;
  token: string;
  submitting?: boolean;
  error?: string | null;
  onTokenChange?: (value: string) => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  onRetry?: () => void;
};

export function LanPairingScreen({
  mode,
  token,
  submitting = false,
  error = null,
  onTokenChange,
  onSubmit,
  onRetry,
}: LanPairingScreenProps) {
  const theme = savedTheme();

  if (mode === "checking") {
    return (
      <main className={`app theme-${theme} lan-pairing-screen is-checking`}>
        <div className="lan-pairing-status" role="status" aria-live="polite">
          <span className="lan-pairing-whale" aria-hidden="true">鲸</span>
          <p>正在连接棋室…</p>
        </div>
      </main>
    );
  }

  if (mode === "offline") {
    return (
      <main className={`app theme-${theme} lan-pairing-screen`}>
        <section className="lan-pairing-card" aria-labelledby="lan-offline-title">
          <span className="lan-pairing-kicker">LOCAL NETWORK</span>
          <h1 id="lan-offline-title">没有找到主机</h1>
          <p>
            请确认主机程序仍在运行，并让这台设备和主机连接到同一个局域网。
          </p>
          {error ? <p className="lan-pairing-error" role="alert">{error}</p> : null}
          <button className="lan-pairing-submit" type="button" onClick={onRetry}>
            重新连接
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className={`app theme-${theme} lan-pairing-screen`}>
      <section className="lan-pairing-card" aria-labelledby="lan-pairing-title">
        <span className="lan-pairing-kicker">PRIVATE CHESS ROOM</span>
        <div className="lan-pairing-heading">
          <span className="lan-pairing-whale" aria-hidden="true">鲸</span>
          <div>
            <h1 id="lan-pairing-title">和主机配对</h1>
            <p>输入主机终端里显示的本次启动配对码，就可以进入 DS 娘的棋室。</p>
          </div>
        </div>

        <form className="lan-pairing-form" onSubmit={onSubmit}>
          <label htmlFor="lan-pairing-token">本次启动配对码</label>
          <input
            id="lan-pairing-token"
            name="lan-pairing-token"
            type="password"
            inputMode="text"
            autoComplete="one-time-code"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={256}
            value={token}
            disabled={submitting}
            aria-invalid={error ? "true" : undefined}
            aria-describedby="lan-pairing-help lan-pairing-error"
            autoFocus
            onChange={(event) => onTokenChange?.(event.target.value)}
          />
          <p id="lan-pairing-help" className="lan-pairing-help">
            配对码只发送给这台主机，不会保存在浏览器里。
          </p>
          <div id="lan-pairing-error" className="lan-pairing-error" role="alert" aria-live="polite">
            {error ?? ""}
          </div>
          <button
            className="lan-pairing-submit"
            type="submit"
            disabled={submitting || token.trim().length === 0}
          >
            {submitting ? "正在配对…" : "进入棋室"}
          </button>
        </form>
      </section>
    </main>
  );
}

export function LanAccessGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>("checking");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submitInFlight = useRef(false);
  const statusSequence = useRef(0);

  function checkAccess() {
    const sequence = ++statusSequence.current;
    setState("checking");
    setError(null);
    const controller = new AbortController();

    void api.lanStatus(controller.signal).then(
      (status) => {
        if (sequence !== statusSequence.current) return;
        setState(gateStateFor(status));
      },
      (reason) => {
        if (controller.signal.aborted || sequence !== statusSequence.current) return;
        setError(lanPairingErrorMessage(reason));
        setState("offline");
      },
    );

    return controller;
  }

  useEffect(() => {
    const controller = checkAccess();
    return () => {
      statusSequence.current += 1;
      controller.abort();
    };
  }, []);

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pairingToken = token.trim();
    if (!pairingToken || submitInFlight.current) return;

    submitInFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const status = await api.pairLan(pairingToken);
      setToken("");
      if (gateStateFor(status) === "allowed") {
        setState("allowed");
      } else {
        setError("主机没有确认配对，请重新查看本次启动配对码。");
      }
    } catch (reason) {
      setToken("");
      setError(lanPairingErrorMessage(reason));
      if (!(reason instanceof ApiError)) setState("offline");
    } finally {
      submitInFlight.current = false;
      setSubmitting(false);
    }
  }

  if (state === "allowed") return <>{children}</>;

  return (
    <LanPairingScreen
      mode={state}
      token={token}
      submitting={submitting}
      error={error}
      onTokenChange={(value) => {
        setToken(value.slice(0, 256));
        if (error) setError(null);
      }}
      onSubmit={(event) => void pair(event)}
      onRetry={() => checkAccess()}
    />
  );
}
