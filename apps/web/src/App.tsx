import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, subscribeToGame } from "./api";
import { Board } from "./components/Board";
import { CompanionPanel } from "./components/CompanionPanel";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { Drawer } from "./components/Drawer";
import { ThemeSwitcher } from "./components/ThemeSwitcher";
import {
  FALLBACK_GAME,
  type GameSnapshot,
  type MemoryItem,
  type OpeningImportFormat,
  type OpeningImportRecord,
  type OpeningImportResult,
  type ProviderSettings,
  type ServerEvent,
  type ThemeName,
} from "./types";

type DrawerName = "record" | "memory" | "settings" | null;

const gameInvalidationEvents = new Set([
  "game.restarted",
  "game.resigned",
  "game.undone",
  "move.accepted",
  "companion.reply",
  "chat.message",
]);

const fallbackSettings: ProviderSettings = {
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-v4-flash",
  timeoutMs: 5500,
  empathyEnabled: true,
  credential: {
    configured: false,
    usableForCurrentBaseUrl: false,
    source: "none",
  },
};

function readTheme(): ThemeName {
  const value = localStorage.getItem("ds-companion-theme");
  return value === "night" || value === "manga" ? value : "sea";
}

export default function App() {
  const [theme, setTheme] = useState<ThemeName>(readTheme);
  const [game, setGame] = useState<GameSnapshot>(FALLBACK_GAME);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(true);
  const [drawer, setDrawer] = useState<DrawerName>(null);
  const [confirmResign, setConfirmResign] = useState(false);
  const [confirmClearData, setConfirmClearData] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [settings, setSettings] = useState<ProviderSettings>(fallbackSettings);
  const [replayPly, setReplayPly] = useState<number | null>(null);
  const lastSequence = useRef(0);

  useEffect(() => {
    localStorage.setItem("ds-companion-theme", theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    async function bootstrap() {
      try {
        await api.health();
        let snapshot: GameSnapshot;
        try {
          snapshot = await api.currentGame();
        } catch {
          snapshot = await api.createGame();
        }
        if (!active) return;
        setGame(snapshot);
        // REST board versions and WebSocket event sequences are independent.
        lastSequence.current = 0;
        setConnected(true);
      } catch {
        if (active) {
          setConnected(false);
          setToast("本地服务未连接；当前只显示棋盘预览，请先启动本地服务。");
        }
      } finally {
        if (active) setBusy(false);
      }
    }
    bootstrap();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (game.id === "offline-preview") return;
    let refreshTimer: number | undefined;
    const unsubscribe = subscribeToGame(
      game.id,
      (event: ServerEvent) => {
        if (event.type === "error") {
          setToast(String((event.payload as { message?: string }).message ?? "连接异常"));
          return;
        }
        if (event.gameId && event.gameId !== game.id) return;
        if (event.type === "connection.ready") {
          // A restarted local service begins a fresh event sequence. Reset the
          // cursor and immediately reload its authoritative board.
          lastSequence.current = event.sequence;
          void api
            .getGame(game.id)
            .then(setGame)
            .catch(() => setConnected(false));
          return;
        }
        if (event.sequence < lastSequence.current) return;
        lastSequence.current = event.sequence;
        if (!gameInvalidationEvents.has(event.type)) return;

        // The server owns the board. Events invalidate the local view; the
        // complete, versioned game is read before rendering a new line.
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          void api
            .getGame(game.id)
            .then((snapshot) => {
              setGame((current) =>
                current.id === snapshot.id &&
                current.boardVersion > snapshot.boardVersion
                  ? current
                  : snapshot,
              );
            })
            .catch(() => setConnected(false));
        }, 45);
      },
      setConnected,
    );
    return () => {
      window.clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [game.id]);

  useEffect(() => setReplayPly(null), [game.id, game.boardVersion]);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  async function handleMove(move: string) {
    if (busy || replayPly !== null || game.status !== "playing" || game.turn !== "red") return;
    setBusy(true);
    if (!connected) {
      setToast("本地服务未连接，暂时不能落子。");
      setBusy(false);
      return;
    }
    try {
      setGame((current) => ({ ...current, expression: "thinking", statusText: "盯着你这一步…" }));
      setGame(await api.move(game.id, move, game.boardVersion));
    } catch (error) {
      setToast(error instanceof Error ? error.message : "这一步没有走成");
      try {
        setGame(await api.currentGame());
      } catch {
        setConnected(false);
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleChat(text: string) {
    if (!connected) {
      setToast("本地服务未连接，消息还不能送达。");
      return;
    }
    const now = new Date().toISOString();
    setGame((current) => ({
      ...current,
      messages: [
        ...current.messages,
        { id: `optimistic-${Date.now()}`, role: "user", text, createdAt: now },
      ],
    }));
    setBusy(true);
    try {
      setGame(await api.chat(game.id, text));
    } catch (error) {
      setToast(error instanceof Error ? error.message : "消息没有送达");
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (busy || game.moves.length === 0) return;
    if (!connected) {
      setToast("离线演示不会重算棋盘，请连接本地服务后使用悔棋。");
      return;
    }
    setBusy(true);
    try {
      setGame(await api.undo(game.id, game.boardVersion));
    } catch (error) {
      setToast(error instanceof Error ? error.message : "现在不能悔棋");
    } finally {
      setBusy(false);
    }
  }

  async function restart() {
    setBusy(true);
    try {
      if (connected) setGame(await api.restart(game.id));
      else setGame({ ...FALLBACK_GAME, id: "offline-preview", messages: [...FALLBACK_GAME.messages] });
    } catch {
      setToast("新一盘没有摆好，再试一次。");
    } finally {
      setBusy(false);
    }
  }

  async function resign() {
    setConfirmResign(false);
    setBusy(true);
    try {
      if (connected) setGame(await api.resign(game.id, game.boardVersion));
      else {
        setGame((current) => ({
          ...current,
          status: "resigned",
          expression: "comfort",
          statusText: "把胜负轻轻放下",
          messages: [
            ...current.messages,
            {
              id: `resign-${Date.now()}`,
              role: "companion",
              text: "这一盘就到这里。不是输掉，只是我们今天先走到这儿。",
              expression: "comfort",
              createdAt: new Date().toISOString(),
            },
          ],
        }));
      }
    } catch {
      setToast("认输状态没有保存。");
    } finally {
      setBusy(false);
    }
  }

  async function openDrawer(name: DrawerName) {
    setDrawer(name);
    if (name === "memory") {
      try {
        setMemories((await api.memories()).items);
      } catch {
        setMemories([]);
      }
    }
    if (name === "settings") {
      try {
        setSettings(await api.settings());
      } catch {
        setSettings(fallbackSettings);
      }
    }
  }

  const latestMove = game.moves.at(-1);
  const replayMove = replayPly === null ? undefined : game.moves.find((move) => move.ply === replayPly);
  const turnLabel =
    game.status === "playing"
      ? game.turn === "red"
        ? "你的回合"
        : "她的回合"
      : game.status === "draw"
        ? "和棋"
        : "本局结束";

  return (
    <main className={`app theme-${theme}`}>
      <div className="ambient-shape ambient-one" />
      <div className="ambient-shape ambient-two" />

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">鲸</span>
          <div>
            <h1>DS 娘 · 情感象棋</h1>
            <p>她记得的不只是胜负</p>
          </div>
        </div>

        <div className="game-state">
          <span className="turn-mark">{game.turn === "red" ? "红" : "黑"}</span>
          <div>
            <strong>{turnLabel}</strong>
            <span>{latestMove ? `刚才：${latestMove.notation}` : "新局 · 你执红"}</span>
          </div>
        </div>

        <div className="top-actions">
          <ThemeSwitcher value={theme} onChange={setTheme} />
          <button type="button" onClick={() => void openDrawer("memory")}>记忆</button>
          <button type="button" onClick={() => void openDrawer("settings")}>设置</button>
        </div>
      </header>

      <div className="workspace">
        <section className="game-column">
          <div className="game-meta">
            <div>
              <span className="meta-kicker">第 {Math.floor(game.moves.length / 2) + 1} 回合</span>
              <h2>
                {replayMove
                  ? `正在回看第 ${replayMove.ply} 手 · ${replayMove.notation}`
                  : game.status === "playing"
                    ? "慢慢想，我不催你"
                    : "这盘棋已经有了结尾"}
              </h2>
            </div>
            <button
              className="record-link"
              type="button"
              onClick={() => replayMove ? setReplayPly(null) : void openDrawer("record")}
            >
              {replayMove ? "回到当前局面" : "查看棋谱"} <span>{replayMove ? "↩" : "↗"}</span>
            </button>
          </div>

          <Board
            fen={replayMove?.afterFen ?? game.fen}
            turn={game.turn}
            legalMoves={replayMove ? [] : game.legalMoves}
            lastMove={replayMove?.iccs ?? game.lastMove}
            disabled={
              busy || !connected || replayMove !== undefined || game.status !== "playing"
            }
            onMove={(move) => void handleMove(move)}
          />

          <div className="game-controls">
            <button type="button" disabled={busy || !connected || replayMove !== undefined || game.moves.length === 0} onClick={() => void undo()}>
              悔一步
            </button>
            <button type="button" disabled={busy || !connected || replayMove !== undefined || game.status !== "playing"} onClick={() => setConfirmResign(true)}>
              先到这里
            </button>
            <span className="control-note">
              <i className={connected ? "is-connected" : ""} />
              {connected ? "本地保存中" : "等待本地服务"}
            </span>
            <button
              className="primary-button"
              type="button"
              disabled={busy || (!connected && !replayMove)}
              onClick={() => replayMove ? setReplayPly(null) : void restart()}
            >
              {replayMove ? "继续当前对局" : "重新摆一盘"}
            </button>
          </div>
        </section>

        <CompanionPanel game={game} connected={connected} busy={busy} onChat={handleChat} />
      </div>

      <Drawer open={drawer === "record"} title="这一盘的棋谱" eyebrow="BOARD LOG" onClose={() => setDrawer(null)}>
        {game.moves.length === 0 ? (
          <div className="drawer-empty">
            <span>棋谱还是空的</span>
            <p>第一步落下后，这里会把你们的每个来回排成时间线。</p>
          </div>
        ) : (
          <ol className="move-list">
            {Array.from({ length: Math.ceil(game.moves.length / 2) }, (_, index) => {
              const red = game.moves[index * 2];
              const black = game.moves[index * 2 + 1];
              return (
                <li key={index}>
                  <span>{index + 1}</span>
                  <button
                    type="button"
                    disabled={!red?.afterFen}
                    onClick={() => {
                      if (!red) return;
                      setReplayPly(red.ply);
                      setDrawer(null);
                    }}
                  >
                    {red?.notation ?? "—"}
                  </button>
                  <button
                    type="button"
                    disabled={!black?.afterFen}
                    onClick={() => {
                      if (!black) return;
                      setReplayPly(black.ply);
                      setDrawer(null);
                    }}
                  >
                    {black?.notation ?? "…"}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </Drawer>

      <Drawer open={drawer === "memory"} title="她记住的事" eyebrow="LOCAL MEMORY" onClose={() => setDrawer(null)}>
        <p className="drawer-intro">这些记忆只保存在本机。你可以逐条删除，也可以让一切重新开始。</p>
        {memories.length === 0 ? (
          <div className="drawer-empty">
            <span>还没有形成长期记忆</span>
            <p>多下几盘、多聊几句，她才会慢慢记住你的习惯。</p>
          </div>
        ) : (
          <div className="memory-list">
            {memories.map((memory) => (
              <MemoryEditor
                key={memory.id}
                memory={memory}
                onChange={(updated) =>
                  setMemories((items) =>
                    items.map((item) => (item.id === updated.id ? updated : item)),
                  )
                }
                onDelete={() =>
                  setMemories((items) => items.filter((item) => item.id !== memory.id))
                }
              />
            ))}
          </div>
        )}
        <button
          className="danger-outline"
          type="button"
          disabled={memories.length === 0}
          onClick={async () => {
            if (connected) await api.clearMemories();
            setMemories([]);
          }}
        >
          清空所有长期记忆
        </button>
      </Drawer>

      <Drawer open={drawer === "settings"} title="陪伴设置" eyebrow="PREFERENCES" onClose={() => setDrawer(null)}>
        <SettingsForm
          active={drawer === "settings"}
          connected={connected}
          settings={settings}
          onClearData={() => setConfirmClearData(true)}
          onClearCredential={async () => {
            if (!connected) return fallbackSettings.credential;
            await api.deleteProviderCredential();
            const refreshed = await api.settings();
            setSettings(refreshed);
            setToast(
              refreshed.credential.configured
                ? "本地 Key 已清除；环境变量中的 Key 仍在生效。"
                : "本机 Key 已清除。",
            );
            return refreshed.credential;
          }}
          onSave={async (next, apiKey) => {
            try {
              if (!connected) throw new Error("LOCAL_SERVICE_OFFLINE");
              if (apiKey) {
                await api.updateProviderCredential(next.baseUrl, apiKey);
              }
              const saved = await api.updateSettings({
                baseUrl: next.baseUrl,
                model: next.model,
                timeoutMs: next.timeoutMs,
                empathyEnabled: next.empathyEnabled,
              });
              setSettings(saved);
              setToast("设置已经收好。");
              setDrawer(null);
            } catch (error) {
              setToast("连接设置没有保存，请检查地址与 Key。");
              throw error;
            }
          }}
        />
        <OpeningImportForm active={drawer === "settings"} connected={connected} />
      </Drawer>

      <ConfirmDialog
        open={confirmResign}
        title="真的要先停在这里吗？"
        body="DS 娘会记住这盘走到哪里，但不会拿这次认输逗你。"
        confirmLabel="这盘认输"
        tone="danger"
        onCancel={() => setConfirmResign(false)}
        onConfirm={() => void resign()}
      />

      <ConfirmDialog
        open={confirmClearData}
        title="清空本机上的所有记录？"
        body="对局、聊天、情绪快照、长期记忆、模型设置和本机 Key 都会被删除，这个操作无法撤销。"
        confirmLabel="彻底清空"
        tone="danger"
        onCancel={() => setConfirmClearData(false)}
        onConfirm={() => {
          void (async () => {
            setConfirmClearData(false);
            setBusy(true);
            try {
              if (connected) {
                await api.clearAllData();
                const fresh = await api.createGame();
                setGame(fresh);
              } else {
                setGame({ ...FALLBACK_GAME, messages: [...FALLBACK_GAME.messages] });
              }
              setMemories([]);
              setSettings(fallbackSettings);
              setDrawer(null);
              setToast("本地记录已经彻底清空。");
            } catch (error) {
              setToast(error instanceof Error ? error.message : "清空失败");
            } finally {
              setBusy(false);
            }
          })();
        }}
      />

      {toast ? <div className="toast" role="status">{toast}</div> : null}
    </main>
  );
}

function MemoryEditor({
  memory,
  onChange,
  onDelete,
}: {
  memory: MemoryItem;
  onChange: (memory: MemoryItem) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(memory.content);
  const [saving, setSaving] = useState(false);

  async function save() {
    const trimmed = content.trim();
    if (!trimmed || trimmed === memory.content) {
      setContent(memory.content);
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      onChange(await api.updateMemory(memory.id, trimmed));
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <article>
      <span>{memory.kind.replace("-", " ")}</span>
      {editing ? (
        <textarea
          className="memory-edit"
          value={content}
          maxLength={1000}
          autoFocus
          onChange={(event) => setContent(event.target.value)}
        />
      ) : (
        <p>{memory.content}</p>
      )}
      <div className="memory-actions">
        {editing ? (
          <>
            <button type="button" disabled={saving || !content.trim()} onClick={() => void save()}>
              {saving ? "保存中…" : "保存"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setContent(memory.content);
                setEditing(false);
              }}
            >
              取消
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setEditing(true)}>
            修改
          </button>
        )}
        <button
          type="button"
          disabled={saving}
          onClick={async () => {
            await api.deleteMemory(memory.id);
            onDelete();
          }}
        >
          忘掉这条
        </button>
      </div>
    </article>
  );
}

function SettingsForm({
  active,
  connected,
  settings,
  onSave,
  onClearCredential,
  onClearData,
}: {
  active: boolean;
  connected: boolean;
  settings: ProviderSettings;
  onSave: (settings: ProviderSettings, apiKey?: string) => Promise<void>;
  onClearCredential: () => Promise<ProviderSettings["credential"]>;
  onClearData: () => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [discovery, setDiscovery] = useState<ModelDiscoveryState>({ status: "idle" });
  const [saving, setSaving] = useState(false);
  const [clearingCredential, setClearingCredential] = useState(false);
  const discoverySequence = useRef(0);
  const discoveryAbort = useRef<AbortController | null>(null);

  useEffect(() => setDraft(settings), [settings]);

  useEffect(() => {
    if (active) return;
    discoverySequence.current += 1;
    discoveryAbort.current?.abort();
    discoveryAbort.current = null;
    setApiKey("");
    setDiscovery({ status: "idle" });
  }, [active]);

  const normalizedDraftUrl = normalizeProviderUrl(draft.baseUrl);
  const normalizedSavedUrl = normalizeProviderUrl(settings.baseUrl);
  const credentialUsable =
    Boolean(normalizedDraftUrl) &&
    normalizedDraftUrl === normalizedSavedUrl &&
    settings.credential.usableForCurrentBaseUrl;
  const canDiscover =
    connected && Boolean(normalizedDraftUrl) && (apiKey.length > 0 || credentialUsable);
  const valid =
    Boolean(normalizedDraftUrl) &&
    draft.model.trim().length > 0 &&
    draft.timeoutMs >= 1000 &&
    draft.timeoutMs <= 30000;

  async function discoverModels(baseUrl: string, key: string | undefined) {
    const sequence = ++discoverySequence.current;
    discoveryAbort.current?.abort();
    const controller = new AbortController();
    discoveryAbort.current = controller;
    setDiscovery({ status: "loading" });

    try {
      const catalog = await api.discoverProviderModels(
        {
          baseUrl,
          ...(key ? { apiKey: key } : {}),
          timeoutMs: draft.timeoutMs,
        },
        controller.signal,
      );
      if (controller.signal.aborted || sequence !== discoverySequence.current) return;
      const uniqueModels = Array.from(
        new Set(catalog.models.map((model) => model.trim()).filter(Boolean)),
      );
      setModels(uniqueModels);
      setDiscovery({
        status: uniqueModels.length ? "ready" : "empty",
        count: uniqueModels.length,
        fetchedAt: catalog.fetchedAt,
      });
    } catch (reason) {
      if (controller.signal.aborted || sequence !== discoverySequence.current) return;
      if (
        reason instanceof ApiError &&
        (reason.code === "PROVIDER_AUTH_FAILED" ||
          reason.status === 401 ||
          reason.status === 403)
      ) {
        setDiscovery({ status: "unauthorized" });
      } else if (
        reason instanceof ApiError &&
        (reason.code === "PROVIDER_MODELS_NOT_FOUND" ||
          reason.status === 404 ||
          reason.status === 405 ||
          reason.status === 501)
      ) {
        setDiscovery({ status: "unsupported" });
      } else {
        setDiscovery({ status: "error" });
      }
    } finally {
      if (sequence === discoverySequence.current) discoveryAbort.current = null;
    }
  }

  useEffect(() => {
    if (!active) return;
    if (!canDiscover || !normalizedDraftUrl) {
      discoverySequence.current += 1;
      discoveryAbort.current?.abort();
      discoveryAbort.current = null;
      setDiscovery({ status: "idle" });
      return;
    }

    const sequence = ++discoverySequence.current;
    discoveryAbort.current?.abort();
    discoveryAbort.current = null;
    setDiscovery({ status: "waiting" });
    const timeout = window.setTimeout(() => {
      if (sequence !== discoverySequence.current) return;
      void discoverModels(normalizedDraftUrl, apiKey || undefined);
    }, 800);
    return () => {
      window.clearTimeout(timeout);
      if (sequence === discoverySequence.current) discoverySequence.current += 1;
      discoveryAbort.current?.abort();
    };
  }, [
    active,
    apiKey,
    canDiscover,
    connected,
    draft.timeoutMs,
    normalizedDraftUrl,
    settings.credential.usableForCurrentBaseUrl,
  ]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || !connected || saving) return;
    setSaving(true);
    try {
      await onSave(draft, apiKey || undefined);
      setApiKey("");
    } catch {
      // The parent displays a deliberately credential-free error message.
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="settings-form" onSubmit={(event) => void submit(event)}>
      <label>
        <span>OpenAI-compatible 地址</span>
        <input
          type="url"
          value={draft.baseUrl}
          placeholder="https://api.deepseek.com"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
        />
      </label>
      <label className="provider-key-field">
        <span>API Key</span>
        <input
          type="password"
          name="provider-api-key"
          value={apiKey}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={settings.credential.configured ? "已配置 · 不会回显" : "输入后自动发现模型"}
          onChange={(event) => setApiKey(event.target.value)}
        />
        <small>只发送给本机服务；不会写入浏览器，也不会从服务端回显。</small>
      </label>
      <label className="provider-model-field">
        <span>模型名称</span>
        <input
          type="text"
          list="provider-model-options"
          value={draft.model}
          placeholder="deepseek-v4-flash"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => setDraft({ ...draft, model: event.target.value })}
        />
        <datalist id="provider-model-options">
          {models.map((model) => <option key={model} value={model} />)}
        </datalist>
      </label>
      <div className={`model-discovery model-discovery-${discovery.status}`}>
        <p aria-live="polite" aria-atomic="true">{modelDiscoveryMessage(discovery)}</p>
        <button
          type="button"
          disabled={!canDiscover || discovery.status === "loading"}
          onClick={() => {
            if (normalizedDraftUrl) {
              void discoverModels(normalizedDraftUrl, apiKey || undefined);
            }
          }}
        >
          {discovery.status === "loading" ? "正在刷新…" : "刷新模型"}
        </button>
      </div>
      <label>
        <span>超时（毫秒）</span>
        <input
          type="number"
          min={1000}
          max={30000}
          value={draft.timeoutMs}
          onChange={(event) => setDraft({ ...draft, timeoutMs: Number(event.target.value) })}
        />
      </label>
      <label className="toggle-row">
        <span>
          <strong>体贴模式</strong>
          <small>沮丧时降低压迫，但不会直接送大子。</small>
        </span>
        <input
          type="checkbox"
          checked={draft.empathyEnabled}
          onChange={(event) => setDraft({ ...draft, empathyEnabled: event.target.checked })}
        />
      </label>
      <div className="key-status">
        <span className={settings.credential.usableForCurrentBaseUrl ? "is-ready" : ""} />
        <div>
          <p>{credentialMessage(settings, apiKey.length > 0)}</p>
          <button
            type="button"
            disabled={!connected || !settings.credential.configured || clearingCredential}
            onClick={() => {
              void (async () => {
                setClearingCredential(true);
                discoverySequence.current += 1;
                discoveryAbort.current?.abort();
                setApiKey("");
                try {
                  const credential = await onClearCredential();
                  setDraft((current) => ({ ...current, credential }));
                  setModels([]);
                  setDiscovery({ status: "idle" });
                } catch {
                  setDiscovery({ status: "error" });
                } finally {
                  setClearingCredential(false);
                }
              })();
            }}
          >
            {clearingCredential ? "正在清除…" : "清除本机 Key"}
          </button>
        </div>
      </div>
      <button className="primary-button" type="submit" disabled={!valid || !connected || saving}>
        {saving ? "正在保存…" : connected ? "保存设置" : "连接本地服务后保存"}
      </button>
      <button className="danger-outline" type="button" onClick={onClearData}>
        清空全部本地数据
      </button>
    </form>
  );
}

type ModelDiscoveryState =
  | { status: "idle" | "waiting" | "loading" | "unauthorized" | "unsupported" | "error" }
  | { status: "ready" | "empty"; count: number; fetchedAt: string };

function normalizeProviderUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    url.pathname = url.pathname
      .replace(/\/+$/, "")
      .replace(/\/(?:chat\/completions|models)$/i, "")
      .replace(/\/+$/, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function modelDiscoveryMessage(state: ModelDiscoveryState) {
  switch (state.status) {
    case "idle":
      return "输入新 Key，或使用与当前地址匹配的本机 Key 来发现模型。";
    case "waiting":
      return "地址或 Key 已更新，稍后自动检查模型列表。";
    case "loading":
      return "正在通过本机服务发现可用模型…";
    case "ready":
      return `发现 ${state.count} 个模型；也可以继续手动输入名称。`;
    case "empty":
      return "服务返回了空列表，仍可手动输入模型名称。";
    case "unauthorized":
      return "Key 无效或没有读取模型列表的权限；可修正后刷新。";
    case "unsupported":
      return "这个服务没有模型列表接口，请直接手动输入模型名称。";
    case "error":
      return "暂时无法读取模型列表；当前模型名称没有被清空。";
  }
}

function credentialMessage(settings: ProviderSettings, hasNewKey: boolean) {
  if (hasNewKey) return "新 Key 只暂存在当前设置面板中，保存后会立即清空输入。";
  if (!settings.credential.configured) return "本机尚未配置 Key，将使用离线人物台词。";
  if (!settings.credential.usableForCurrentBaseUrl) {
    return "本机已有 Key，但它不适用于当前服务地址。";
  }
  return settings.credential.source === "environment"
    ? "当前地址使用环境变量中的 Key；密钥不会回显。"
    : "当前地址已有本机配置文件中的 Key；密钥不会回显。";
}

function OpeningImportForm({
  active,
  connected,
}: {
  active: boolean;
  connected: boolean;
}) {
  const [format, setFormat] = useState<OpeningImportFormat>("iccs");
  const [sourceName, setSourceName] = useState("");
  const [content, setContent] = useState("");
  const [imports, setImports] = useState<OpeningImportRecord[]>([]);
  const [result, setResult] = useState<OpeningImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!active || !connected) return;
    let cancelled = false;
    void api
      .openingImports()
      .then(({ imports: saved }) => {
        if (!cancelled) setImports(saved);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : "最近导入记录暂时没有读到。");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, connected]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = content.trim();
    if (!trimmed || loading || !connected) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const imported = await api.importOpenings({
        format,
        content: trimmed,
        ...(sourceName.trim() ? { sourceName: sourceName.trim() } : {}),
      });
      setResult(imported);
      setImports((current) => {
        const incoming = new Set(imported.records.map((record) => record.id));
        return [...imported.records, ...current.filter((record) => !incoming.has(record.id))];
      });
      if (imported.valid > 0 && imported.invalid === 0) setContent("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "棋谱没有导入成功，请检查格式后再试。");
    } finally {
      setLoading(false);
    }
  }

  const rejected = result?.records.filter((record) => record.status === "invalid") ?? [];

  return (
    <section className="opening-import" aria-labelledby="opening-import-title">
      <header>
        <span>OPENING LIBRARY</span>
        <h3 id="opening-import-title">导入真人开局棋谱</h3>
        <p>棋谱会在本机逐步复演。合法开局计入 DS 娘的着法频率，出错记录只隔离保存，不会污染棋库。</p>
      </header>

      <form onSubmit={(event) => void submit(event)}>
        <div className="opening-import-row">
          <label>
            <span>格式</span>
            <select
              value={format}
              onChange={(event) => setFormat(event.target.value as OpeningImportFormat)}
            >
              <option value="iccs">ICCS 着法</option>
              <option value="pgn">PGN（ICCS 记谱）</option>
            </select>
          </label>
          <label>
            <span>来源名（可选）</span>
            <input
              type="text"
              maxLength={120}
              value={sourceName}
              placeholder="例如：我的常用开局"
              onChange={(event) => setSourceName(event.target.value)}
            />
          </label>
        </div>
        <label className="opening-import-content">
          <span>棋谱内容</span>
          <textarea
            value={content}
            spellCheck={false}
            placeholder={
              format === "iccs"
                ? "每盘一行，例如：h2e2 h7e7 b0c2 b9c7"
                : '[Event "随手棋"]\n\n1. h2e2 h7e7 2. b0c2 b9c7 *'
            }
            onChange={(event) => setContent(event.target.value)}
          />
        </label>
        <button
          className="primary-button"
          type="submit"
          disabled={!connected || loading || content.trim().length === 0}
        >
          {loading ? "正在逐步校验…" : connected ? "校验并导入" : "连接本地服务后导入"}
        </button>
      </form>

      {result ? (
        <div className={`opening-import-result${result.invalid ? " has-warning" : ""}`} role="status">
          <strong>
            已检查 {result.total} 盘，{result.valid} 盘进入开局库
          </strong>
          <span>{result.invalid ? `${result.invalid} 盘已隔离` : "每一步都通过了合法性检查"}</span>
        </div>
      ) : null}

      {error ? <p className="opening-import-error" role="alert">{error}</p> : null}

      {rejected.length > 0 ? (
        <div className="opening-import-rejected">
          <strong>隔离原因</strong>
          {rejected.map((record) => (
            <article key={record.id}>
              <span>{record.sourceName || "未命名棋谱"}</span>
              <p>{record.error || "复演过程中发现非法着法。"}</p>
            </article>
          ))}
        </div>
      ) : null}

      <div className="opening-import-history">
        <div className="opening-import-history-title">
          <strong>最近导入</strong>
          <span>{imports.length ? `${imports.length} 条记录` : "还没有记录"}</span>
        </div>
        {imports.length > 0 ? (
          <ol>
            {imports.slice(0, 8).map((record) => (
              <li key={record.id}>
                <i className={record.status === "valid" ? "is-valid" : "is-invalid"} />
                <div>
                  <strong>{record.sourceName || "未命名棋谱"}</strong>
                  <span>
                    {record.format.toUpperCase()} · {record.moves.length} 手 · {formatImportTime(record.createdAt)}
                  </span>
                </div>
                <em>{record.status === "valid" ? "已收录" : "已隔离"}</em>
              </li>
            ))}
          </ol>
        ) : (
          <p className="opening-import-history-empty">导入后，她会逐渐熟悉这些开局习惯。</p>
        )}
      </div>
    </section>
  );
}

function formatImportTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "刚刚";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
