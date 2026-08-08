import type {
  ChatReplyInput,
  CompanionMoveContext,
  CompanionProviderPort,
  CoreMoveResult,
  CorePosition,
  CoreSelection,
  GameCorePort,
  ProviderConfig,
  ReplayChatReplyInput,
  RoundReplyInput,
} from "../src/types.ts";

function parseFen(fen: string): { ply: number; turn: "red" | "black" } {
  const match = /^fake:(\d+):(red|black)$/u.exec(fen);
  if (!match) throw new Error("INVALID_FAKE_FEN");
  return { ply: Number(match[1]), turn: match[2] as "red" | "black" };
}

export class FakeCore implements GameCorePort {
  create(initialFen?: string): CorePosition {
    return this.inspect(initialFen ?? "fake:0:red");
  }

  inspect(fen: string): CorePosition {
    const parsed = parseFen(fen);
    return {
      fen,
      turn: parsed.turn,
      phase: parsed.ply < 12 ? "opening" : parsed.ply < 60 ? "middle" : "end",
      status: { state: "active", check: false },
      legalMoves: parsed.turn === "red" ? ["h2e2"] : ["a0a1"],
    };
  }

  applyMove(fen: string, iccs: string): CoreMoveResult {
    if (iccs === "bad0") throw new Error("ILLEGAL_MOVE");
    const parsed = parseFen(fen);
    const turn = parsed.turn === "red" ? "black" : "red";
    const afterFen = `fake:${parsed.ply + 1}:${turn}`;
    return {
      beforeFen: fen,
      afterFen,
      fen: afterFen,
      iccs,
      notation: `着法${parsed.ply + 1}`,
      turn,
      phase: parsed.ply < 11 ? "opening" : "middle",
      status: { state: "active", check: false },
      legalMoves: turn === "red" ? ["h2e2"] : ["a0a1"],
      tags: iccs === "h2e2" ? ["central"] : [],
      givesCheck: false,
      captured: false,
    };
  }

  async selectCompanionMove(
    _fen: string,
    _context: CompanionMoveContext,
  ): Promise<CoreSelection> {
    return {
      iccs: "a0a1",
      reason: "保持中路计划",
      tags: ["plan"],
    };
  }
}

export class FakeProvider implements CompanionProviderPort {
  async generateRoundReply(
    input: RoundReplyInput,
    _config: ProviderConfig,
  ): Promise<{
    reply: {
      boardVersion: number;
      reactionToUserMove: string;
      lineAfterOwnMove: string;
      expression: "happy";
      referencedEventIds: string[];
    };
    usedFallback: boolean;
  }> {
    return {
      reply: {
        boardVersion: input.boardVersion,
        reactionToUserMove: "我看到这一步了。",
        lineAfterOwnMove: "轮到你啦。",
        expression: "happy",
        referencedEventIds: [`move:${input.userEvent.boardVersion}`],
      },
      usedFallback: false,
    };
  }

  async generateChatReply(
    input: ChatReplyInput,
    _config: ProviderConfig,
  ): Promise<{
    content: string;
    expression: "happy";
    usedFallback: boolean;
  }> {
    return {
      content: `我听见了：${input.message}`,
      expression: "happy",
      usedFallback: false,
    };
  }

  async generateReplayChatReply(
    input: ReplayChatReplyInput,
    _config: ProviderConfig,
  ): Promise<{
    content: string;
    expression: "thinking";
    usedFallback: boolean;
  }> {
    return {
      content: `复盘第 ${input.frame.frameIndex} 手：${input.message}`,
      expression: "thinking",
      usedFallback: false,
    };
  }
}

export class DeferredRoundProvider extends FakeProvider {
  private resolver:
    | ((value: Awaited<ReturnType<FakeProvider["generateRoundReply"]>>) => void)
    | undefined;

  override generateRoundReply(
    input: RoundReplyInput,
    _config: ProviderConfig,
  ): Promise<Awaited<ReturnType<FakeProvider["generateRoundReply"]>>> {
    return new Promise((resolve) => {
      this.resolver = resolve;
      this.input = input;
    });
  }

  private input: RoundReplyInput | undefined;

  resolve(): void {
    if (!this.resolver || !this.input) throw new Error("No pending round reply");
    this.resolver({
      reply: {
        boardVersion: this.input.boardVersion,
        reactionToUserMove: "这是一条已经过期的回复。",
        lineAfterOwnMove: "不应该显示。",
        expression: "happy",
        referencedEventIds: [`move:${this.input.userEvent.boardVersion}`],
      },
      usedFallback: false,
    });
  }
}
