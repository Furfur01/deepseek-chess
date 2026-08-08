import { FormEvent, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ApiError, api, subscribeToGame } from "./api";
import type { BoardMotionPosition } from "./board-motion";
import { Board } from "./components/Board";
import { CompanionPanel } from "./components/CompanionPanel";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { Drawer } from "./components/Drawer";
import { ReplayControls } from "./components/ReplayControls";
import {
  ReplayAnalysisPanel,
  type BoundReplayBoardHint,
} from "./components/ReplayAnalysisPanel";
import { ReplayDrawerContent } from "./components/ReplayDrawerContent";
import { ReplayVariationPanel } from "./components/ReplayVariationPanel";
import { ThemeSwitcher } from "./components/ThemeSwitcher";
import { buildReplayFrame, clampReplayIndex, qualitativeMoveReview } from "./replay";
import { toReplayDiscussionTurns } from "./replay-chat";
import {
  INITIAL_REPLAY_VARIATION_STATE,
  reduceReplayVariation,
  replayVariationBoardHint,
  replayVariationMoveList,
  replayVariationTimeline,
  variationHintMatchesPosition,
  variationPositionMatchesRoot,
  type ReplayVariationRoot,
} from "./replay-variation";
import {
  INITIAL_CHAT_STREAM_STATE,
  chatRequestIdentityMatches,
  reduceChatStream,
  type ChatStreamState,
  type ChatStreamUpdate,
} from "./chat-stream";
import {
  DEFAULT_PIKAFISH_SETTINGS,
  PIKAFISH_LIMITS,
  isPikafishSettingsValid,
  pikafishStatusLabel,
  withPikafishEnabled,
} from "./pikafish-settings";
import {
  FALLBACK_GAME,
  type GameArchiveItem,
  type GameSnapshot,
  type MemoryItem,
  type OpeningImportFormat,
  type OpeningImportRecord,
  type OpeningImportResult,
  type PikafishSettings,
  type PikafishStatus,
  type ProviderSettings,
  type ReplayVariationPowerProfile,
  type ServerEvent,
  type ThemeName,
  type TimelineMessage,
} from "./types";

type DrawerName = "record" | "memory" | "settings" | null;

type MessageAnnotation = Pick<TimelineMessage, "reasoning" | "localFallback">;

type ReplaySession =
  | {
      source: "current";
      sessionId: number;
      gameId: string;
      index: number;
      playing: boolean;
    }
  | {
      source: "history";
      sessionId: number;
      gameId: string;
      snapshot: GameSnapshot;
      index: number;
      playing: boolean;
    };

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

const fallbackPikafishStatus: PikafishStatus = {
  state: "unavailable",
  available: false,
};

function readTheme(): ThemeName {
  const value = localStorage.getItem("ds-companion-theme");
  return value === "night" || value === "manga" ? value : "sea";
}

function streamDraftMessage(
  base: TimelineMessage,
  state: ChatStreamState,
): TimelineMessage {
  return {
    ...base,
    text: state.content,
    reasoning: state.reasoning || undefined,
    expression: state.expression ?? base.expression ?? "thinking",
    localFallback: state.usedFallback || undefined,
    pending: state.pending,
  };
}

function upsertTimelineMessage(
  messages: TimelineMessage[],
  message: TimelineMessage,
) {
  const index = messages.findIndex((candidate) => candidate.id === message.id);
  if (index < 0) return [...messages, message];
  return messages.map((candidate, candidateIndex) =>
    candidateIndex === index ? message : candidate,
  );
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
  const [pikafishSettings, setPikafishSettings] = useState<PikafishSettings>(
    DEFAULT_PIKAFISH_SETTINGS,
  );
  const [pikafishStatus, setPikafishStatus] = useState<PikafishStatus>(
    fallbackPikafishStatus,
  );
  const [replay, setReplay] = useState<ReplaySession | null>(null);
  const [variation, dispatchVariation] = useReducer(
    reduceReplayVariation,
    INITIAL_REPLAY_VARIATION_STATE,
  );
  const [variationPowerProfile, setVariationPowerProfile] =
    useState<ReplayVariationPowerProfile>("max");
  const [variationHintRefresh, setVariationHintRefresh] = useState(0);
  const [replayBoardHint, setReplayBoardHint] = useState<BoundReplayBoardHint | null>(null);
  const [replayDiscussion, setReplayDiscussion] = useState<TimelineMessage[]>([]);
  const [replayChatBusy, setReplayChatBusy] = useState(false);
  const [replayChatError, setReplayChatError] = useState<string | null>(null);
  const [liveChatDraft, setLiveChatDraft] = useState<TimelineMessage | null>(null);
  const [messageAnnotations, setMessageAnnotations] = useState<Record<string, MessageAnnotation>>({});
  const [archive, setArchive] = useState<GameArchiveItem[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [loadingGameId, setLoadingGameId] = useState<string | null>(null);
  const lastSequence = useRef(0);
  const historyLoadSequence = useRef(0);
  const historyLoadAbort = useRef<AbortController | null>(null);
  const liveChatAbort = useRef<AbortController | null>(null);
  const liveChatRequestSequence = useRef(0);
  const liveChatExpectedIdentity = useRef<{ gameId: string; boardVersion: number } | null>(null);
  const replayChatAbort = useRef<AbortController | null>(null);
  const replayChatRequestSequence = useRef(0);
  const replayChatExpectedIdentity = useRef<{
    gameId: string;
    boardVersion: number;
    sessionId: number;
    frameIndex: number;
  } | null>(null);
  const replaySessionSequence = useRef(0);
  const variationSessionSequence = useRef(0);
  const variationPositionSequence = useRef(0);
  const variationPositionAbort = useRef<AbortController | null>(null);
  const variationHintSequence = useRef(0);
  const variationHintAbort = useRef<AbortController | null>(null);
  const variationRef = useRef(variation);
  variationRef.current = variation;

  useEffect(() => {
    localStorage.setItem("ds-companion-theme", theme);
  }, [theme]);

  useEffect(() => () => {
    historyLoadSequence.current += 1;
    historyLoadAbort.current?.abort();
    liveChatRequestSequence.current += 1;
    liveChatAbort.current?.abort();
    replayChatRequestSequence.current += 1;
    replayChatAbort.current?.abort();
    variationPositionSequence.current += 1;
    variationPositionAbort.current?.abort();
    variationHintSequence.current += 1;
    variationHintAbort.current?.abort();
  }, []);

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

  const previousGameId = useRef(game.id);
  useEffect(() => {
    if (previousGameId.current === game.id) return;
    previousGameId.current = game.id;
    const hadLiveRequest = liveChatAbort.current !== null;
    liveChatRequestSequence.current += 1;
    liveChatAbort.current?.abort();
    liveChatAbort.current = null;
    liveChatExpectedIdentity.current = null;
    setLiveChatDraft(null);
    setMessageAnnotations({});
    if (hadLiveRequest) setBusy(false);
  }, [game.id]);

  useEffect(() => {
    const expected = liveChatExpectedIdentity.current;
    if (
      !expected ||
      (expected.gameId === game.id && expected.boardVersion === game.boardVersion)
    ) {
      return;
    }
    liveChatRequestSequence.current += 1;
    liveChatAbort.current?.abort();
    liveChatAbort.current = null;
    liveChatExpectedIdentity.current = null;
    setLiveChatDraft(null);
    setBusy(false);
  }, [game.id, game.boardVersion]);

  useEffect(() => {
    if (!replay || replay.source === "history") return;
    if (replay.gameId !== game.id) {
      exitReplay();
      return;
    }
    const index = clampReplayIndex(replay.index, game.moves.length);
    if (index !== replay.index) {
      cancelReplayChatRequest();
      setReplay({ ...replay, index, playing: false });
    }
  }, [game.id, game.moves.length, replay?.gameId, replay?.index, replay?.source]);

  const replayGame = replay?.source === "history" ? replay.snapshot : game;
  const replayFrame = replay ? buildReplayFrame(replayGame, replay.index) : null;
  const displayGame = replayFrame?.snapshot ?? game;
  const isReplaying = replay !== null;
  const variationActive = variation.root !== null;
  const variationTimeline = useMemo(
    () => replayVariationTimeline(variation.position),
    [variation.position],
  );
  const replayIdentity = replay
    ? {
        sessionId: replay.sessionId,
        gameId: replay.gameId,
        frameIndex: replay.index,
        boardVersion: replayGame.boardVersion,
      }
    : null;
  const replayIdentityRef = useRef(replayIdentity);
  replayIdentityRef.current = replayIdentity;
  const gameIdentityRef = useRef({ gameId: game.id, boardVersion: game.boardVersion });
  gameIdentityRef.current = { gameId: game.id, boardVersion: game.boardVersion };

  useEffect(() => {
    const expected = replayChatExpectedIdentity.current;
    if (!expected || chatRequestIdentityMatches(expected, replayIdentity)) return;
    cancelReplayChatRequest();
  }, [
    replay?.sessionId,
    replay?.gameId,
    replay?.index,
    replayGame.boardVersion,
  ]);

  useEffect(() => {
    const root = variation.root;
    if (!root) return;
    if (
      !replay ||
      replay.gameId !== root.gameId ||
      replayGame.boardVersion !== root.mainlineBoardVersion
    ) {
      closeReplayVariation();
      setToast("原棋谱已经变化，临时试走已安全退出。");
    }
  }, [
    replay?.gameId,
    replayGame.boardVersion,
    variation.root?.sessionId,
  ]);

  useEffect(() => {
    const root = variation.root;
    const position = variation.position;
    if (!root || !position || !variationPositionMatchesRoot(position, root)) return;

    variationHintSequence.current += 1;
    variationHintAbort.current?.abort();
    const sequence = variationHintSequence.current;
    const controller = new AbortController();
    variationHintAbort.current = controller;
    const positionKey = position.positionKey;
    dispatchVariation({ type: "hint.requested", positionKey });

    void api.replayVariationHint(
      root.gameId,
      {
        rootFrameIndex: root.rootFrameIndex,
        expectedBoardVersion: root.mainlineBoardVersion,
        moves: replayVariationMoveList(position),
        powerProfile: variationPowerProfile,
      },
      controller.signal,
    ).then((hint) => {
      const current = variationRef.current;
      if (
        controller.signal.aborted ||
        sequence !== variationHintSequence.current ||
        current.root?.sessionId !== root.sessionId ||
        !variationHintMatchesPosition(hint, current.position)
      ) {
        return;
      }
      dispatchVariation({ type: "hint.accepted", hint });
    }).catch((error) => {
      const current = variationRef.current;
      if (
        controller.signal.aborted ||
        sequence !== variationHintSequence.current ||
        current.root?.sessionId !== root.sessionId ||
        current.position?.positionKey !== positionKey
      ) {
        return;
      }
      dispatchVariation({
        type: "hint.failed",
        positionKey,
        message: error instanceof Error ? error.message : "皮卡鱼提示没有算出来",
      });
    }).finally(() => {
      if (sequence === variationHintSequence.current) {
        variationHintAbort.current = null;
      }
    });

    return () => controller.abort();
  }, [
    variation.root?.sessionId,
    variation.position?.positionKey,
    variationPowerProfile,
    variationHintRefresh,
  ]);
  const latestReplayReply = [...replayDiscussion]
    .reverse()
    .find((message) => message.role === "companion");
  const annotatedLiveMessages = displayGame.messages.map((message) =>
    messageAnnotations[message.id]
      ? { ...message, ...messageAnnotations[message.id] }
      : message,
  );
  const companionDisplayGame = isReplaying
    ? {
        ...displayGame,
        messages: [...displayGame.messages, ...replayDiscussion],
        expression: latestReplayReply?.expression ?? displayGame.expression,
        statusText: variationActive
          ? "临时试走中，返回原谱后我们再接着聊"
          : "陪你把这一手慢慢看清楚",
      }
    : {
        ...displayGame,
        messages: liveChatDraft
          ? [...annotatedLiveMessages, liveChatDraft]
          : annotatedLiveMessages,
        expression: liveChatDraft?.expression ?? displayGame.expression,
        statusText: liveChatDraft?.pending ? "把想法一点点说给你听" : displayGame.statusText,
      };

  useEffect(() => {
    if (!replay?.playing) return;
    if (drawer || confirmResign || confirmClearData) {
      setReplay((current) =>
        current?.playing ? { ...current, playing: false } : current,
      );
      return;
    }
    const total = replayGame.moves.length;
    if (replay.index >= total) {
      setReplay((current) => (current ? { ...current, playing: false } : current));
      return;
    }
    const timer = window.setTimeout(() => {
      cancelReplayChatRequest();
      setReplay((current) => {
        if (!current || !current.playing) return current;
        const nextIndex = clampReplayIndex(current.index + 1, total);
        return {
          ...current,
          index: nextIndex,
          playing: nextIndex < total,
        };
      });
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [
    replay?.playing,
    replay?.index,
    replayGame.id,
    replayGame.moves.length,
    drawer,
    confirmResign,
    confirmClearData,
  ]);

  useEffect(() => {
    if (!replay) return;
    const pauseWhenHidden = () => {
      if (document.hidden) {
        setReplay((current) => (current ? { ...current, playing: false } : current));
      }
    };
    document.addEventListener("visibilitychange", pauseWhenHidden);
    return () => document.removeEventListener("visibilitychange", pauseWhenHidden);
  }, [Boolean(replay)]);

  useEffect(() => {
    if (!replay || drawer || confirmResign || confirmClearData) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.isContentEditable ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT"
      ) {
        return;
      }
      const total = replayGame.moves.length;
      if (variationRef.current.root) {
        if (event.key === "Escape") {
          event.preventDefault();
          closeReplayVariation();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
          event.preventDefault();
          void undoReplayVariation();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        exitReplay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        seekReplay((replay?.index ?? 0) - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        seekReplay((replay?.index ?? 0) + 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        seekReplay(0);
      } else if (event.key === "End") {
        event.preventDefault();
        seekReplay(total);
      } else if (event.key === " ") {
        event.preventDefault();
        toggleReplay();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [replay, replayGame.id, replayGame.moves.length, drawer, confirmResign, confirmClearData, variationActive]);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 3600);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  async function handleMove(move: string) {
    if (busy || isReplaying || game.status !== "playing" || game.turn !== "red") return;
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
    if (isReplaying || busy) return;
    if (!connected) {
      setToast("本地服务未连接，消息还不能送达。");
      return;
    }

    const identity = { gameId: game.id, boardVersion: game.boardVersion };
    const requestId = ++liveChatRequestSequence.current;
    const controller = new AbortController();
    liveChatAbort.current?.abort();
    liveChatAbort.current = controller;
    liveChatExpectedIdentity.current = identity;
    const now = new Date().toISOString();
    const optimisticUserId = `optimistic-chat-${requestId}`;
    const draftBase: TimelineMessage = {
      id: `live-companion-${requestId}`,
      role: "companion",
      text: "",
      expression: "thinking",
      pending: true,
      streamProvisional: true,
      createdAt: now,
    };
    let streamState = { ...INITIAL_CHAT_STREAM_STATE };
    let metaReceived = false;
    const requestIsCurrent = () => {
      const currentIdentity = gameIdentityRef.current;
      return (
        !controller.signal.aborted &&
        requestId === liveChatRequestSequence.current &&
        chatRequestIdentityMatches(identity, currentIdentity)
      );
    };

    setGame((current) => ({
      ...current,
      messages: [
        ...current.messages,
        { id: optimisticUserId, role: "user", text, createdAt: now },
      ],
    }));
    setLiveChatDraft(streamDraftMessage(draftBase, streamState));
    setBusy(true);
    try {
      const result = await api.chatStream(
        identity.gameId,
        text,
        identity.boardVersion,
        {
          onMeta: (meta) => {
            if (!requestIsCurrent()) return;
            metaReceived = true;
            if (!meta.userMessage) return;
            setGame((current) => {
              if (current.id !== identity.gameId) return current;
              const withoutOptimistic = current.messages.filter(
                (message) => message.id !== optimisticUserId,
              );
              return {
                ...current,
                messages: upsertTimelineMessage(withoutOptimistic, meta.userMessage!),
              };
            });
          },
          onUpdate: (update: ChatStreamUpdate) => {
            if (!requestIsCurrent()) return;
            streamState = reduceChatStream(streamState, update);
            setLiveChatDraft(streamDraftMessage(draftBase, streamState));
          },
        },
        controller.signal,
      );
      if (
        !requestIsCurrent() ||
        result.mode !== "active" ||
        result.gameId !== identity.gameId ||
        result.boardVersion !== identity.boardVersion
      ) {
        return;
      }

      const companionMessage = result.companionMessage ?? {
        id: `live-final-${requestId}`,
        role: "companion" as const,
        text: result.content,
        expression: result.expression,
        createdAt: new Date().toISOString(),
      };
      const finalCompanion: TimelineMessage = {
        ...companionMessage,
        text: result.content,
        expression: result.expression,
        reasoning: result.reasoning || undefined,
        localFallback: result.usedFallback,
        pending: false,
        streamProvisional: undefined,
      };
      setMessageAnnotations((current) => ({
        ...current,
        [finalCompanion.id]: {
          reasoning: finalCompanion.reasoning,
          localFallback: finalCompanion.localFallback,
        },
      }));
      setGame((current) => {
        if (current.id !== identity.gameId) return current;
        const base = result.legacySnapshot?.id === identity.gameId
          ? result.legacySnapshot
          : current;
        let messages = base.messages.filter(
          (message) => message.id !== optimisticUserId,
        );
        if (result.userMessage) {
          messages = upsertTimelineMessage(messages, result.userMessage);
        }
        messages = upsertTimelineMessage(messages, finalCompanion);
        return {
          ...base,
          messages,
          expression: result.expression,
        };
      });
      setLiveChatDraft(null);
    } catch (error) {
      if (!requestIsCurrent()) return;
      setLiveChatDraft(null);
      if (!metaReceived) {
        setGame((current) => ({
          ...current,
          messages: current.messages.filter(
            (message) => message.id !== optimisticUserId,
          ),
        }));
      }
      setToast(error instanceof Error ? error.message : "消息没有送达");
    } finally {
      if (requestId === liveChatRequestSequence.current) {
        liveChatAbort.current = null;
        liveChatExpectedIdentity.current = null;
        setBusy(false);
      }
    }
  }

  function cancelReplayChatRequest() {
    replayChatRequestSequence.current += 1;
    replayChatAbort.current?.abort();
    replayChatAbort.current = null;
    replayChatExpectedIdentity.current = null;
    setReplayDiscussion((current) =>
      current.filter((message) => !message.streamProvisional),
    );
    setReplayChatBusy(false);
    setReplayChatError(null);
  }

  function clearReplayDiscussion() {
    cancelReplayChatRequest();
    replaySessionSequence.current += 1;
    setReplayDiscussion([]);
  }

  function cancelReplayVariationRequests() {
    variationPositionSequence.current += 1;
    variationPositionAbort.current?.abort();
    variationPositionAbort.current = null;
    variationHintSequence.current += 1;
    variationHintAbort.current?.abort();
    variationHintAbort.current = null;
  }

  function closeReplayVariation() {
    cancelReplayVariationRequests();
    variationRef.current = INITIAL_REPLAY_VARIATION_STATE;
    dispatchVariation({ type: "close" });
    setReplay((current) => current ? { ...current, playing: false } : current);
  }

  async function requestReplayVariationPosition(
    root: ReplayVariationRoot,
    moves: string[],
  ) {
    variationPositionSequence.current += 1;
    variationPositionAbort.current?.abort();
    const sequence = variationPositionSequence.current;
    const controller = new AbortController();
    variationPositionAbort.current = controller;
    variationHintSequence.current += 1;
    variationHintAbort.current?.abort();
    variationHintAbort.current = null;
    dispatchVariation({ type: "position.requested" });

    try {
      const position = await api.replayVariationPosition(
        root.gameId,
        {
          rootFrameIndex: root.rootFrameIndex,
          expectedBoardVersion: root.mainlineBoardVersion,
          moves,
        },
        controller.signal,
      );
      const current = variationRef.current;
      if (
        controller.signal.aborted ||
        sequence !== variationPositionSequence.current ||
        current.root?.sessionId !== root.sessionId ||
        !variationPositionMatchesRoot(position, root)
      ) {
        return;
      }
      dispatchVariation({ type: "position.accepted", position });
    } catch (error) {
      const current = variationRef.current;
      if (
        controller.signal.aborted ||
        sequence !== variationPositionSequence.current ||
        current.root?.sessionId !== root.sessionId
      ) {
        return;
      }
      if (
        error instanceof ApiError &&
        (error.code === "BOARD_VERSION_CONFLICT" || error.code === "REPLAY_VARIATION_CHANGED")
      ) {
        closeReplayVariation();
        setToast("原棋谱已经变化，这条试走分支已退出。");
        return;
      }
      const message = error instanceof ApiError && error.code === "ILLEGAL_VARIATION_MOVE"
        ? "这一步在试走局面里不合法，棋盘没有改变。"
        : error instanceof Error
          ? error.message
          : "试走局面没有建立成功";
      dispatchVariation({ type: "position.failed", message });
      setToast(message);
    } finally {
      if (sequence === variationPositionSequence.current) {
        variationPositionAbort.current = null;
      }
    }
  }

  async function startReplayVariation() {
    if (!replay || !replayFrame || variationRef.current.root || !connected) return;
    cancelReplayChatRequest();
    setReplay((current) => current ? { ...current, playing: false } : current);
    const root: ReplayVariationRoot = {
      sessionId: ++variationSessionSequence.current,
      gameId: replay.gameId,
      rootFrameIndex: replayFrame.index,
      mainlineBoardVersion: replayGame.boardVersion,
    };
    variationRef.current = reduceReplayVariation(variationRef.current, {
      type: "start",
      root,
    });
    dispatchVariation({ type: "start", root });
    await requestReplayVariationPosition(root, []);
  }

  async function handleReplayVariationMove(move: string) {
    const current = variationRef.current;
    const root = current.root;
    const position = current.position;
    if (
      !root ||
      !position ||
      current.positionPending ||
      position.moves.length >= 128 ||
      !position.legalMoves.includes(move)
    ) {
      return;
    }
    await requestReplayVariationPosition(root, [
      ...replayVariationMoveList(position),
      move,
    ]);
  }

  async function undoReplayVariation() {
    const current = variationRef.current;
    const root = current.root;
    const position = current.position;
    if (!root || !position || current.positionPending || position.moves.length === 0) return;
    await requestReplayVariationPosition(
      root,
      replayVariationMoveList(position).slice(0, -1),
    );
  }

  function exitReplay() {
    closeReplayVariation();
    clearReplayDiscussion();
    setReplay(null);
  }

  async function handleReplayChat(text: string) {
    const identity = replayIdentityRef.current;
    if (!identity || replayChatBusy) return;
    if (!connected) {
      setReplayChatError("本地服务还没连上，暂时不能一起复盘。");
      return;
    }

    setReplay((current) => current ? { ...current, playing: false } : current);
    const requestId = ++replayChatRequestSequence.current;
    const controller = new AbortController();
    replayChatAbort.current?.abort();
    replayChatAbort.current = controller;
    replayChatExpectedIdentity.current = identity;
    setReplayChatBusy(true);
    setReplayChatError(null);

    const now = new Date().toISOString();
    const userMessage: TimelineMessage = {
      id: `replay-user-${identity.sessionId}-${requestId}`,
      role: "user",
      text,
      replayDiscussion: true,
      replayFrameIndex: identity.frameIndex,
      createdAt: now,
    };
    const companionDraftBase: TimelineMessage = {
      id: `replay-companion-${identity.sessionId}-${requestId}`,
      role: "companion",
      text: "",
      expression: "thinking",
      pending: true,
      streamProvisional: true,
      replayDiscussion: true,
      replayFrameIndex: identity.frameIndex,
      createdAt: now,
    };
    let streamState = { ...INITIAL_CHAT_STREAM_STATE };
    setReplayDiscussion((current) => [
      ...current,
      userMessage,
      streamDraftMessage(companionDraftBase, streamState),
    ]);

    const recentDiscussion = toReplayDiscussionTurns(
      replayDiscussion,
      identity.frameIndex,
    );

    try {
      const requestIsCurrent = () => {
        const currentIdentity = replayIdentityRef.current;
        return (
          !controller.signal.aborted &&
          requestId === replayChatRequestSequence.current &&
          chatRequestIdentityMatches(identity, currentIdentity)
        );
      };
      const reply = await api.replayChatStream(
        identity.gameId,
        identity.frameIndex,
        text,
        recentDiscussion,
        identity.boardVersion,
        {
          onUpdate: (update: ChatStreamUpdate) => {
            if (!requestIsCurrent()) return;
            streamState = reduceChatStream(streamState, update);
            const draft = streamDraftMessage(companionDraftBase, streamState);
            setReplayDiscussion((current) =>
              current.map((message) =>
                message.id === companionDraftBase.id ? draft : message,
              ),
            );
          },
        },
        controller.signal,
      );
      const currentIdentity = replayIdentityRef.current;
      if (
        controller.signal.aborted ||
        requestId !== replayChatRequestSequence.current ||
        !currentIdentity ||
        currentIdentity.sessionId !== identity.sessionId ||
        currentIdentity.gameId !== identity.gameId ||
        currentIdentity.frameIndex !== identity.frameIndex ||
        currentIdentity.boardVersion !== identity.boardVersion
      ) {
        return;
      }
      if (
        reply.mode !== "replay" ||
        reply.gameId !== identity.gameId ||
        reply.frameIndex !== identity.frameIndex ||
        reply.boardVersion !== identity.boardVersion
      ) {
        setReplayChatError("她的回复对应不上这一手，已经替你拦下了。请再问一次。");
        setReplayDiscussion((current) =>
          current.filter((message) => message.id !== companionDraftBase.id),
        );
        return;
      }
      const finalMessage: TimelineMessage = {
        ...companionDraftBase,
        text: reply.content,
        reasoning: reply.reasoning || undefined,
        expression: reply.expression,
        pending: false,
        streamProvisional: undefined,
        localFallback: reply.usedFallback,
        createdAt: new Date().toISOString(),
      };
      setReplayDiscussion((current) =>
        current.map((message) =>
          message.id === companionDraftBase.id ? finalMessage : message,
        ),
      );
    } catch (error) {
      const currentIdentity = replayIdentityRef.current;
      if (
        controller.signal.aborted ||
        requestId !== replayChatRequestSequence.current ||
        !currentIdentity ||
        currentIdentity.sessionId !== identity.sessionId ||
        currentIdentity.gameId !== identity.gameId ||
        currentIdentity.frameIndex !== identity.frameIndex ||
        currentIdentity.boardVersion !== identity.boardVersion
      ) {
        return;
      }
      setReplayDiscussion((current) =>
        current.filter((message) => message.id !== companionDraftBase.id),
      );
      setReplayChatError(error instanceof Error ? error.message : "她刚才没答上来，再问一次吧。");
    } finally {
      if (requestId === replayChatRequestSequence.current) {
        replayChatAbort.current = null;
        replayChatExpectedIdentity.current = null;
        setReplayChatBusy(false);
      }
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
    if (name !== "record") cancelHistoryLoad();
    setDrawer(name);
    if (name === "record" && connected) {
      setArchiveLoading(true);
      try {
        setArchive((await api.gameArchive(30)).games);
      } catch {
        setArchive([]);
        setToast("历史棋局暂时没有读取到，当前这盘仍可复盘。");
      } finally {
        setArchiveLoading(false);
      }
    }
    if (name === "memory") {
      try {
        setMemories((await api.memories()).items);
      } catch {
        setMemories([]);
      }
    }
    if (name === "settings") {
      const [providerResult, pikafishResult, pikafishStatusResult] = await Promise.allSettled([
        api.settings(),
        api.pikafishSettings(),
        api.pikafishStatus(),
      ]);
      setSettings(
        providerResult.status === "fulfilled" ? providerResult.value : fallbackSettings,
      );
      setPikafishSettings(
        pikafishResult.status === "fulfilled"
          ? pikafishResult.value
          : DEFAULT_PIKAFISH_SETTINGS,
      );
      setPikafishStatus(
        pikafishStatusResult.status === "fulfilled"
          ? pikafishStatusResult.value
          : fallbackPikafishStatus,
      );
    }
  }

  function cancelHistoryLoad() {
    historyLoadSequence.current += 1;
    historyLoadAbort.current?.abort();
    historyLoadAbort.current = null;
    setLoadingGameId(null);
  }

  function closeDrawer() {
    cancelHistoryLoad();
    setDrawer(null);
  }

  function startCurrentReplay(index = 0) {
    if (game.moves.length === 0) return;
    cancelHistoryLoad();
    closeReplayVariation();
    clearReplayDiscussion();
    setReplay({
      source: "current",
      sessionId: replaySessionSequence.current,
      gameId: game.id,
      index: clampReplayIndex(index, game.moves.length),
      playing: false,
    });
    setDrawer(null);
  }

  async function startHistoryReplay(gameId: string) {
    if (loadingGameId === gameId) return;
    cancelReplayChatRequest();
    historyLoadAbort.current?.abort();
    const controller = new AbortController();
    const sequence = ++historyLoadSequence.current;
    historyLoadAbort.current = controller;
    setLoadingGameId(gameId);
    try {
      const snapshot = await api.getGame(gameId, controller.signal);
      if (controller.signal.aborted || sequence !== historyLoadSequence.current) {
        return;
      }
      closeReplayVariation();
      clearReplayDiscussion();
      setReplay({
        source: "history",
        sessionId: replaySessionSequence.current,
        gameId,
        snapshot,
        index: 0,
        playing: false,
      });
      setDrawer(null);
    } catch (error) {
      if (controller.signal.aborted || sequence !== historyLoadSequence.current) {
        return;
      }
      setToast(error instanceof Error ? error.message : "这盘旧棋没有读取到");
    } finally {
      if (sequence === historyLoadSequence.current) {
        historyLoadAbort.current = null;
        setLoadingGameId(null);
      }
    }
  }

  function seekReplay(index: number) {
    if (variationRef.current.root) return;
    const nextIndex = clampReplayIndex(index, replayGame.moves.length);
    if (replay && nextIndex !== replay.index) cancelReplayChatRequest();
    setReplay((current) => {
      if (!current) return current;
      return {
        ...current,
        index: nextIndex,
        playing: false,
      };
    });
  }

  function toggleReplay() {
    if (variationRef.current.root) return;
    if (replay && !replay.playing && replay.index >= replayGame.moves.length) {
      cancelReplayChatRequest();
    }
    setReplay((current) => {
      if (!current || replayGame.moves.length === 0) return current;
      return {
        ...current,
        index: !current.playing && current.index >= replayGame.moves.length ? 0 : current.index,
        playing: !current.playing,
      };
    });
  }

  function focusReplayChat() {
    if (variationRef.current.root) return;
    setReplay((current) => current ? { ...current, playing: false } : current);
    window.requestAnimationFrame(() => {
      const input = document.getElementById("message-input");
      if (input instanceof HTMLTextAreaElement) input.focus();
    });
  }

  const currentReplayMove = replayFrame?.move;
  const variationLastMove = variationTimeline.at(-1);
  const latestMove = variationActive
    ? variationLastMove ?? currentReplayMove
    : isReplaying
      ? currentReplayMove
      : game.moves.at(-1);
  const replayReview = currentReplayMove ? qualitativeMoveReview(currentReplayMove) : undefined;
  const boardFen = variation.position?.fen ?? displayGame.fen;
  const boardTurn = variation.position?.turn ?? displayGame.turn;
  const boardMotionPosition = useMemo<BoardMotionPosition>(
    () => ({
      scope: variation.root
        ? `variation:${variation.root.sessionId}:${variation.root.gameId}:${variation.root.rootFrameIndex}`
        : replay
          ? `replay:${replay.sessionId}:${replay.gameId}`
          : `live:${game.id}`,
      mode: variation.root ? "variation" : isReplaying ? "replay" : "play",
      index: variation.root
        ? variationTimeline.length
        : isReplaying
          ? replayFrame?.index ?? 0
          : game.moves.length,
      fen: boardFen,
      timeline: variation.root
        ? variationTimeline
        : isReplaying
          ? replayGame.moves
          : game.moves,
    }),
    [
      boardFen,
      game.id,
      game.moves,
      isReplaying,
      replay?.gameId,
      replay?.sessionId,
      replayFrame?.index,
      replayGame.moves,
      variation.root?.sessionId,
      variationTimeline,
    ],
  );
  const activeReplayBoardHint = replay && replayBoardHint &&
    replayBoardHint.gameId === replay.gameId &&
    replayBoardHint.sessionId === replay.sessionId &&
    replayBoardHint.boardVersion === replayGame.boardVersion &&
    replayBoardHint.frameIndex === replayFrame?.index &&
    (replayFrame.index === 0
      ? replayBoardHint.playedMove === null
      : replayBoardHint.playedMove === currentReplayMove?.iccs)
    ? replayBoardHint
    : null;
  const activeBoardHint = variationActive
    ? replayVariationBoardHint(variation.hint, variation.position)
    : activeReplayBoardHint;
  const turnLabel =
    variationActive
      ? variation.position
        ? `试走 · 分支第 ${variation.position.moves.length} 手`
        : "试走 · 正在建立分支"
      : isReplaying
      ? `复盘 · ${replayFrame?.index ?? 0}/${replayFrame?.total ?? 0} 手`
      : game.status === "playing"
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
          <span className="turn-mark">{boardTurn === "red" ? "红" : "黑"}</span>
          <div>
            <strong>{turnLabel}</strong>
            <span>{latestMove ? `${variationActive ? "分支" : isReplaying ? "当前" : "刚才"}：${latestMove.notation}` : isReplaying ? "开局位置" : "新局 · 你执红"}</span>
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
              <span className="meta-kicker">
                {variationActive
                  ? `试走分支 · 源自第 ${variation.root?.rootFrameIndex ?? 0} 手 · 已走 ${variation.position?.moves.length ?? 0} 手`
                  : isReplaying
                  ? `${replay?.source === "history" ? "往局" : "本局"}复盘 · 第 ${replayFrame?.index ?? 0}/${replayFrame?.total ?? 0} 手`
                  : `第 ${Math.floor(game.moves.length / 2) + 1} 回合`}
              </span>
              <h2>
                {variationActive
                  ? variationLastMove
                    ? `${variationLastMove.side === "red" ? "红方" : "黑方"}试走 · ${variationLastMove.notation}`
                    : "从这个局面探索另一条变化"
                  : isReplaying
                  ? currentReplayMove
                    ? `${currentReplayMove.side === "red" ? "红方" : "黑方"} · ${currentReplayMove.notation}`
                    : "从棋子尚未移动时开始"
                  : game.status === "playing"
                    ? "慢慢想，我不催你"
                    : "这盘棋已经有了结尾"}
              </h2>
            </div>
            <button
              className="record-link"
              type="button"
              disabled={variationActive}
              onClick={() => void openDrawer("record")}
            >
              {isReplaying ? "切换棋谱" : "棋谱与复盘"} <span>↗</span>
            </button>
          </div>

          <Board
            fen={boardFen}
            turn={boardTurn}
            legalMoves={variationActive ? variation.position?.legalMoves ?? [] : isReplaying ? [] : game.legalMoves}
            lastMove={variationActive ? variationLastMove?.iccs : isReplaying ? currentReplayMove?.iccs : game.lastMove}
            motionPosition={boardMotionPosition}
            reviewHint={activeBoardHint}
            interactiveSide={variationActive ? variation.position?.turn ?? null : undefined}
            disabled={variationActive
              ? !connected || variation.positionPending || !variation.position || variation.position.legalMoves.length === 0
              : busy || !connected || isReplaying || game.status !== "playing"}
            mode={isReplaying ? "replay" : "play"}
            replayLabel={variationActive
              ? `试走分支第 ${variation.position?.moves.length ?? 0} 手`
              : isReplaying
                ? `第 ${replayFrame?.index ?? 0}/${replayFrame?.total ?? 0} 手`
                : undefined}
            onMove={(move) => variationActive
              ? void handleReplayVariationMove(move)
              : void handleMove(move)}
          />

          {isReplaying && replayFrame && replay ? (
            <div className="replay-session-tools">
              {variationActive ? (
                <ReplayVariationPanel
                  position={variation.position}
                  hint={variation.hint}
                  pending={variation.positionPending || variation.hintPending}
                  error={variation.error}
                  powerProfile={variationPowerProfile}
                  onPowerProfileChange={setVariationPowerProfile}
                  onRetry={() => setVariationHintRefresh((value) => value + 1)}
                />
              ) : (
                <ReplayAnalysisPanel
                  gameId={replay.gameId}
                  boardVersion={replayGame.boardVersion}
                  sessionId={replay.sessionId}
                  userColor={replayGame.userColor}
                  index={replayFrame.index}
                  actualMove={currentReplayMove?.iccs}
                  onSeek={seekReplay}
                  onAskDs={focusReplayChat}
                  onBoardHintChange={setReplayBoardHint}
                />
              )}
              <ReplayControls
                index={replayFrame.index}
                total={replayFrame.total}
                playing={replay.playing}
                moveLabel={variationLastMove?.notation ?? currentReplayMove?.notation ?? "开局位置"}
                reviewLabel={variationActive ? undefined : replayReview?.label}
                reviewTone={variationActive ? undefined : replayReview?.tone}
                sourceLabel={replay.source === "history" ? `往局 · ${new Date(replayGame.createdAt).toLocaleDateString("zh-CN")}` : "本局复盘"}
                onSeek={seekReplay}
                onTogglePlay={toggleReplay}
                onOpenRecord={() => void openDrawer("record")}
                variation={variation.root ? {
                  rootIndex: variation.root.rootFrameIndex,
                  branchPly: variation.position?.moves.length ?? 0,
                  pending: variation.positionPending,
                } : undefined}
                onStartVariation={() => void startReplayVariation()}
                onUndoVariation={() => void undoReplayVariation()}
                onExitVariation={closeReplayVariation}
                onExit={exitReplay}
              />
            </div>
          ) : (
            <div className="game-controls">
              <button type="button" disabled={busy || !connected || game.moves.length === 0} onClick={() => void undo()}>
                悔一步
              </button>
              <button type="button" disabled={busy || !connected || game.status !== "playing"} onClick={() => setConfirmResign(true)}>
                先到这里
              </button>
              <span className="control-note">
                <i className={connected ? "is-connected" : ""} />
                {connected ? "本地保存中" : "等待本地服务"}
              </span>
              <button className="primary-button" type="button" disabled={busy || !connected} onClick={() => void restart()}>
                重新摆一盘
              </button>
            </div>
          )}
        </section>

        <CompanionPanel
          game={companionDisplayGame}
          connected={connected}
          busy={isReplaying ? replayChatBusy : busy}
          replayMode={isReplaying}
          replayFrameIndex={replayFrame?.index ?? 0}
          chatError={isReplaying ? replayChatError : null}
          chatDisabledReason={variationActive ? "试走分支暂不发送给 DS；返回原谱后可以继续讨论。" : null}
          onChat={isReplaying ? handleReplayChat : handleChat}
        />
      </div>

      <Drawer open={drawer === "record"} title="棋谱与复盘" eyebrow="REPLAY ROOM" onClose={closeDrawer}>
        <ReplayDrawerContent
          currentGame={game}
          replayGame={replayGame}
          replayIndex={replay?.index ?? replayGame.moves.length}
          active={drawer === "record"}
          archive={archive}
          loadingArchive={archiveLoading}
          loadingGameId={loadingGameId}
          onStartCurrent={startCurrentReplay}
          onLoadHistory={(gameId) => void startHistoryReplay(gameId)}
          onSelectMove={(index) => {
            if (replay) seekReplay(index);
            else startCurrentReplay(index);
            closeDrawer();
          }}
        />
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
          pikafishSettings={pikafishSettings}
          pikafishStatus={pikafishStatus}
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
          onSave={async (next, nextPikafish, apiKey) => {
            try {
              if (!connected) throw new Error("LOCAL_SERVICE_OFFLINE");
              if (apiKey) {
                await api.updateProviderCredential(next.baseUrl, apiKey);
              }
              const [saved, savedPikafish] = await Promise.all([
                api.updateSettings({
                  baseUrl: next.baseUrl,
                  model: next.model,
                  timeoutMs: next.timeoutMs,
                  empathyEnabled: next.empathyEnabled,
                }),
                api.updatePikafishSettings(nextPikafish),
              ]);
              setSettings(saved);
              setPikafishSettings(savedPikafish);
              setToast("设置已经收好。");
              setDrawer(null);
            } catch (error) {
              setToast("设置没有保存，请检查模型连接与皮卡鱼参数。");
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
              exitReplay();
              setArchive([]);
              setSettings(fallbackSettings);
              setPikafishSettings(DEFAULT_PIKAFISH_SETTINGS);
              setPikafishStatus(fallbackPikafishStatus);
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
  pikafishSettings,
  pikafishStatus,
  onSave,
  onClearCredential,
  onClearData,
}: {
  active: boolean;
  connected: boolean;
  settings: ProviderSettings;
  pikafishSettings: PikafishSettings;
  pikafishStatus: PikafishStatus;
  onSave: (
    settings: ProviderSettings,
    pikafishSettings: PikafishSettings,
    apiKey?: string,
  ) => Promise<void>;
  onClearCredential: () => Promise<ProviderSettings["credential"]>;
  onClearData: () => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [pikafishDraft, setPikafishDraft] = useState(pikafishSettings);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [discovery, setDiscovery] = useState<ModelDiscoveryState>({ status: "idle" });
  const [saving, setSaving] = useState(false);
  const [clearingCredential, setClearingCredential] = useState(false);
  const discoverySequence = useRef(0);
  const discoveryAbort = useRef<AbortController | null>(null);

  useEffect(() => setDraft(settings), [settings]);
  useEffect(() => setPikafishDraft(pikafishSettings), [pikafishSettings]);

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
    draft.timeoutMs <= 30000 &&
    isPikafishSettingsValid(pikafishDraft);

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
      await onSave(draft, pikafishDraft, apiKey || undefined);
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
      <fieldset className="pikafish-settings">
        <legend>棋力与皮卡鱼</legend>
        <label className="toggle-row pikafish-toggle">
          <span>
            <strong>启用路线指导</strong>
            <small>关闭后仍会保留下面的参数。</small>
          </span>
          <input
            type="checkbox"
            checked={pikafishDraft.enabled}
            onChange={(event) =>
              setPikafishDraft(
                withPikafishEnabled(pikafishDraft, event.target.checked),
              )
            }
          />
        </label>
        <p className="pikafish-explanation">
          皮卡鱼提供可靠候选路线；DS 娘仍会按性格、计划和当下情绪选招，界面不会显示引擎分数。
        </p>
        <div
          className={`pikafish-runtime-status${pikafishDraft.enabled && pikafishStatus.available ? " is-ready" : ""}`}
          role="status"
        >
          <i aria-hidden="true" />
          <span>{pikafishStatusLabel(pikafishStatus, pikafishDraft.enabled)}</span>
        </div>
        <div className="pikafish-grid">
          <label>
            <span>CPU 线程</span>
            <input
              name="pikafish-threads"
              type="number"
              min={PIKAFISH_LIMITS.threads.min}
              max={PIKAFISH_LIMITS.threads.max}
              value={pikafishDraft.threads}
              disabled={!pikafishDraft.enabled}
              onChange={(event) =>
                setPikafishDraft({ ...pikafishDraft, threads: Number(event.target.value) })
              }
            />
          </label>
          <label>
            <span>内存（MB）</span>
            <input
              name="pikafish-hash"
              type="number"
              min={PIKAFISH_LIMITS.hashMb.min}
              max={PIKAFISH_LIMITS.hashMb.max}
              value={pikafishDraft.hashMb}
              disabled={!pikafishDraft.enabled}
              onChange={(event) =>
                setPikafishDraft({ ...pikafishDraft, hashMb: Number(event.target.value) })
              }
            />
          </label>
          <label>
            <span>每步时间（毫秒）</span>
            <input
              name="pikafish-move-time"
              type="number"
              min={PIKAFISH_LIMITS.moveTimeMs.min}
              max={PIKAFISH_LIMITS.moveTimeMs.max}
              step={10}
              value={pikafishDraft.moveTimeMs}
              disabled={!pikafishDraft.enabled}
              onChange={(event) =>
                setPikafishDraft({ ...pikafishDraft, moveTimeMs: Number(event.target.value) })
              }
            />
          </label>
          <label>
            <span>候选路线数</span>
            <input
              name="pikafish-multipv"
              type="number"
              min={PIKAFISH_LIMITS.multiPv.min}
              max={PIKAFISH_LIMITS.multiPv.max}
              value={pikafishDraft.multiPv}
              disabled={!pikafishDraft.enabled}
              onChange={(event) =>
                setPikafishDraft({ ...pikafishDraft, multiPv: Number(event.target.value) })
              }
            />
          </label>
          <label className="pikafish-guide-field">
            <span>指导长度（半回合）</span>
            <input
              name="pikafish-guide-plies"
              type="number"
              min={PIKAFISH_LIMITS.guidePlies.min}
              max={PIKAFISH_LIMITS.guidePlies.max}
              value={pikafishDraft.guidePlies}
              disabled={!pikafishDraft.enabled}
              onChange={(event) =>
                setPikafishDraft({ ...pikafishDraft, guidePlies: Number(event.target.value) })
              }
            />
          </label>
        </div>
      </fieldset>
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
