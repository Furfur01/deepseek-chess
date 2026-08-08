import { FormEvent, useEffect, useId, useReducer, useRef, useState } from "react";
import {
  createReasoningDisclosureState,
  reduceReasoningDisclosure,
} from "../chat-stream";
import type { GameSnapshot, TimelineMessage } from "../types";
import { CompanionPortrait } from "./CompanionPortrait";

const CHAT_BOTTOM_PROXIMITY_PX = 48;

type ChatScrollMetrics = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

export function isNearChatBottom(
  { scrollTop, scrollHeight, clientHeight }: ChatScrollMetrics,
  proximity = CHAT_BOTTOM_PROXIMITY_PX,
) {
  return scrollHeight - clientHeight - scrollTop <= proximity;
}

function ReasoningPanel({ text, streaming }: { text: string; streaming: boolean }) {
  const contentId = useId();
  const [disclosure, dispatch] = useReducer(
    reduceReasoningDisclosure,
    streaming,
    createReasoningDisclosureState,
  );

  useEffect(() => {
    dispatch({ type: "streaming.changed", streaming });
  }, [streaming]);

  return (
    <section className={`reasoning-panel${streaming ? " is-streaming" : ""}`}>
      <button
        type="button"
        aria-expanded={disclosure.expanded}
        aria-controls={contentId}
        onClick={() => dispatch({ type: "toggle" })}
      >
        <span><i aria-hidden="true">◌</i>脑内想法 · 模型草稿</span>
        <small>{streaming ? "思绪流动中" : disclosure.expanded ? "收起" : "展开"}</small>
      </button>
      {disclosure.expanded ? (
        <div
          id={contentId}
          className="reasoning-content"
          role="region"
          aria-label="模型推理草稿，不代表 DS 娘的真实内心"
          aria-live="off"
        >
          <small>模型推理草稿，可能不准确</small>
          <p>{text}</p>
          {streaming ? <i className="stream-caret" aria-hidden="true" /> : null}
        </div>
      ) : null}
    </section>
  );
}

export function MessageBubble({ message }: { message: TimelineMessage }) {
  if (message.role === "game") {
    return (
      <div className="timeline-event">
        <span className="timeline-line" />
        <span>{message.text}</span>
        {message.move ? <button type="button">{message.move}</button> : null}
        <span className="timeline-line" />
      </div>
    );
  }

  return (
    <article className={`chat-message message-${message.role}${message.pending ? " is-pending" : ""}`}>
      {message.role === "companion" && message.expression ? (
        <CompanionPortrait compact expression={message.expression} />
      ) : null}
      <div className="message-copy">
        {message.role === "companion" && message.reasoning ? (
          <ReasoningPanel text={message.reasoning} streaming={message.pending === true} />
        ) : null}
        {message.text ? <p>{message.text}</p> : null}
        <div className="message-meta">
          {message.replayDiscussion ? (
            <strong>复盘讨论 · {message.replayFrameIndex === 0 ? "开局" : `第 ${message.replayFrameIndex} 手`}</strong>
          ) : null}
          <span>{message.pending ? "正在组织语言…" : new Date(message.createdAt).toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
          })}</span>
        </div>
      </div>
    </article>
  );
}

export function CompanionPanel({
  game,
  connected,
  busy,
  replayMode = false,
  replayFrameIndex = 0,
  chatError,
  chatDisabledReason,
  onChat,
}: {
  game: GameSnapshot;
  connected: boolean;
  busy: boolean;
  replayMode?: boolean;
  replayFrameIndex?: number;
  chatError?: string | null;
  chatDisabledReason?: string | null;
  onChat: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);
  const lastMessage = game.messages.at(-1);
  const lastMessageId = lastMessage?.id;
  const lastMessageProgress = `${lastMessage?.text.length ?? 0}:${lastMessage?.reasoning?.length ?? 0}`;
  const hasVisibleStreamingMessage = game.messages.some(
    (message) =>
      message.role === "companion" &&
      message.pending &&
      Boolean(message.text || message.reasoning),
  );
  const lastReplyUsedFallback = [...game.messages]
    .reverse()
    .find((message) => message.role === "companion")?.localFallback === true;
  const finalCompanion = [...game.messages]
    .reverse()
    .find(
      (message) =>
        message.role === "companion" &&
        message.pending !== true &&
        message.streamProvisional !== true,
    );
  const announcementContext = `${game.id}:${replayMode ? "replay" : "live"}`;
  const announcementContextRef = useRef(announcementContext);
  const announcedMessageIdRef = useRef(finalCompanion?.id ?? null);
  const [finalReplyAnnouncement, setFinalReplyAnnouncement] = useState("");

  useEffect(() => {
    if (announcementContextRef.current !== announcementContext) {
      announcementContextRef.current = announcementContext;
      announcedMessageIdRef.current = finalCompanion?.id ?? null;
      setFinalReplyAnnouncement("");
      return;
    }
    if (!finalCompanion || announcedMessageIdRef.current === finalCompanion.id) return;
    announcedMessageIdRef.current = finalCompanion.id;
    setFinalReplyAnnouncement(`DS 娘回复：${finalCompanion.text}`);
  }, [announcementContext, finalCompanion?.id, finalCompanion?.text]);

  useEffect(() => {
    const element = listRef.current;
    const content = contentRef.current;
    if (!element) return;

    const scrollToLatest = () => {
      if (!followLatestRef.current) return;
      element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
    };
    const onScroll = () => {
      followLatestRef.current = isNearChatBottom(element);
    };

    element.addEventListener("scroll", onScroll, { passive: true });
    const frame = requestAnimationFrame(scrollToLatest);
    let observer: ResizeObserver | undefined;
    if (content && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(scrollToLatest);
      observer.observe(content);
    }

    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    const element = listRef.current;
    if (element && followLatestRef.current) {
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
      element.scrollTo({
        top: element.scrollHeight,
        behavior: lastMessage?.pending || reduceMotion ? "auto" : "smooth",
      });
    }
  }, [game.messages.length, lastMessageId, lastMessageProgress, lastMessage?.pending]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (!value || busy || chatDisabledReason) return;
    followLatestRef.current = true;
    setText("");
    await onChat(value);
  }

  return (
    <aside className="companion-panel">
      <header className="companion-header">
        <CompanionPortrait expression={game.expression} />
        <div className="companion-identity">
          <div className="identity-line">
            <h2>DS 娘</h2>
            <span className="ai-badge">恋人棋伴</span>
          </div>
          <p>{game.statusText}</p>
          <div className="connection-line">
            <span className={`presence-dot${connected ? " is-online" : ""}`} />
            <span>{replayMode ? `复盘讨论 · ${replayFrameIndex === 0 ? "开局" : `第 ${replayFrameIndex} 手`}` : connected ? "记忆与棋局已连接" : "等待本地服务"}</span>
          </div>
        </div>
        <div className={`mood-glyph mood-${game.expression}`} aria-hidden="true">
          {game.expression === "thinking" ? "…" : "〰"}
        </div>
      </header>

      <div className="chat-timeline" ref={listRef} aria-live="off">
        <div className="chat-timeline-content" ref={contentRef}>
          {game.messages.length === 0 ? (
            <div className="chat-empty">
              <span>第一句话还没有落下。</span>
              <p>走一步棋，或先和她打个招呼。</p>
            </div>
          ) : (
            game.messages.map((message) => <MessageBubble key={message.id} message={message} />)
          )}
          {busy && !hasVisibleStreamingMessage ? (
            <div className="typing-row" aria-label="DS 娘正在思考">
              <i />
              <i />
              <i />
            </div>
          ) : null}
        </div>
      </div>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {finalReplyAnnouncement}
      </p>

      {chatError ? <p className="chat-inline-error" role="status">{chatError}</p> : null}
      {lastReplyUsedFallback ? (
        <p className="chat-fallback-note" role="status">
          模型暂时没接上，这句由本地陪伴模式回应。
        </p>
      ) : null}

      <form className={`chat-input${replayMode ? " is-replay-chat" : ""}`} onSubmit={submit}>
        {replayMode ? (
          <p className={`replay-chat-note${chatDisabledReason ? " is-disabled" : ""}`}>
            {chatDisabledReason ?? "本次讨论仅保留到退出复盘，不写入棋谱或长期记忆。"}
          </p>
        ) : null}
        <label className="sr-only" htmlFor="message-input">
          给 DS 娘发消息
        </label>
        <textarea
          id="message-input"
          value={text}
          maxLength={500}
          rows={1}
          placeholder={
            !connected
              ? "启动本地服务后就能聊天"
              : chatDisabledReason
                ? "返回原谱后继续和 DS 讨论"
                : busy
                  ? "她正在想这一手…"
                  : replayMode
                    ? "问问她这一手，或接着聊刚才的话…"
                    : "边下边聊吧"
          }
          disabled={!connected || Boolean(chatDisabledReason)}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" disabled={!connected || !text.trim() || busy || Boolean(chatDisabledReason)}>
          发送
        </button>
      </form>
    </aside>
  );
}
