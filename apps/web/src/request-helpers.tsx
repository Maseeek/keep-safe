export function AgentMark({
  name,
  small = false,
}: {
  name: string;
  small?: boolean;
}) {
  const claude = /claude/i.test(name);
  const codex = /codex/i.test(name);
  return (
    <span
      className={`agent-mark ${claude ? "claude" : codex ? "codex" : "gravity"} ${small ? "small" : ""}`}
      aria-hidden="true"
    >
      {claude ? "\u2733" : codex ? "\u2318" : "A"}
    </span>
  );
}

export function domain(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname || parsed.protocol.replace(/:$/, "") || url;
  } catch {
    return url;
  }
}

export function timeLeft(expiresAt: string, now: number) {
  const seconds = Math.max(
    0,
    Math.ceil((new Date(expiresAt).getTime() - now) / 1000),
  );
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
