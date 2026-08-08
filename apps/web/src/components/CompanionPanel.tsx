import { FormEvent, useEffect, useRef, useState } from "react";
import type { GameSnapshot, TimelineMessage } from "../types";
import { CompanionPortrait } from "./CompanionPortrait";

function MessageBubble({ message }: { message: TimelineMessage }) {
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
        <p>{message.text}</p>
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
  onChat,
}: {
  game: GameSnapshot;
  connected: boolean;
  busy: boolean;
  replayMode?: boolean;
  replayFrameIndex?: number;
  chatError?: string | null;
  onChat: (text: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const lastMessageId = game.messages.at(-1)?.id;

  useEffect(() => {
    const element = listRef.current;
    if (element) element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }, [game.messages.length, lastMessageId]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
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

      <div className="chat-timeline" ref={listRef} aria-live="polite">
        {game.messages.length === 0 ? (
          <div className="chat-empty">
            <span>第一句话还没有落下。</span>
            <p>走一步棋，或先和她打个招呼。</p>
          </div>
        ) : (
          game.messages.map((message) => <MessageBubble key={message.id} message={message} />)
        )}
        {busy ? (
          <div className="typing-row" aria-label="DS 娘正在思考">
            <i />
            <i />
            <i />
          </div>
        ) : null}
      </div>

      {chatError ? <p className="chat-inline-error" role="status">{chatError}</p> : null}

      <form className={`chat-input${replayMode ? " is-replay-chat" : ""}`} onSubmit={submit}>
        {replayMode ? (
          <p className="replay-chat-note">
            本次讨论仅保留到退出复盘，不写入棋谱或长期记忆。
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
            !connected ? "启动本地服务后就能聊天" : busy ? "她正在想这一手…" : replayMode ? "问问她这一手，或接着聊刚才的话…" : "边下边聊吧"
          }
          disabled={!connected}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" disabled={!connected || !text.trim() || busy}>
          发送
        </button>
      </form>
    </aside>
  );
}
