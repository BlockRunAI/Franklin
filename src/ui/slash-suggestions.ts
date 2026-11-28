/** Commands users can invoke from Franklin's terminal input. */
export interface SlashCommandSuggestion {
  command: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandSuggestion[] = [
  { command: "/help", description: "Show commands and shortcuts" },
  { command: "/model", description: "Browse or switch models" },
  { command: "/wallet", description: "Show wallet and balance" },
  { command: "/cost", description: "Show session cost" },
  { command: "/usage", description: "Show token usage and context" },
  { command: "/tokens", description: "Show token and context usage" },
  { command: "/context", description: "Inspect context usage" },
  { command: "/clear", description: "Clear the current conversation" },
  { command: "/retry", description: "Retry the previous prompt" },
  { command: "/compact", description: "Compact conversation history" },
  { command: "/sessions", description: "List saved sessions" },
  { command: "/resume", description: "Resume a saved session" },
  { command: "/session-search", description: "Search past sessions" },
  { command: "/delete", description: "Delete exchanges from this session" },
  { command: "/transcript", description: "Show the full transcript" },
  { command: "/history", description: "Show conversation history" },
  { command: "/tasks", description: "List current tasks" },
  { command: "/goal", description: "Start or manage an autonomous goal" },
  { command: "/loop", description: "Schedule a recurring prompt" },
  { command: "/remember", description: "Save a note to memory" },
  { command: "/flush", description: "Flush pending memory" },
  { command: "/dream", description: "Run memory dreaming" },
  { command: "/brain", description: "Inspect agent memory" },
  { command: "/learnings", description: "Show saved learnings" },
  { command: "/market", description: "Browse or run a market task" },
  { command: "/plan", description: "Plan before executing" },
  { command: "/ultraplan", description: "Create a detailed implementation plan" },
  { command: "/execute", description: "Execute the current plan" },
  { command: "/ultrathink", description: "Think deeply about a prompt" },
  { command: "/noplan", description: "Disable planning for this session" },
  { command: "/moa", description: "Ask multiple models in parallel" },
  { command: "/dump", description: "Dump session data" },
  { command: "/doctor", description: "Run Franklin diagnostics" },
  { command: "/version", description: "Show Franklin version" },
  { command: "/bug", description: "Show issue-reporting link" },
  { command: "/mcp", description: "Inspect MCP servers and tools" },
  { command: "/commit", description: "Review and commit changes" },
  { command: "/review", description: "Review current changes" },
  { command: "/test", description: "Detect and run project tests" },
  { command: "/fix", description: "Fix the latest discussed issue" },
  { command: "/debug", description: "Analyze the latest error" },
  { command: "/explain", description: "Explain code or a file" },
  { command: "/search", description: "Search the codebase" },
  { command: "/find", description: "Find files by pattern" },
  { command: "/refactor", description: "Refactor code" },
  { command: "/doc", description: "Generate documentation" },
  { command: "/push", description: "Push the current branch" },
  { command: "/pr", description: "Create a pull request" },
  { command: "/undo", description: "Undo the last commit, keep changes" },
  { command: "/status", description: "Show Git status" },
  { command: "/diff", description: "Show the current diff" },
  { command: "/log", description: "Show recent commits" },
  { command: "/branch", description: "Show or manage branches" },
  { command: "/stash", description: "Stash current changes" },
  { command: "/unstash", description: "Reapply stashed changes" },
  { command: "/vim", description: "Toggle Vim input mode" },
  { command: "/exit", description: "Exit Franklin" },
  { command: "/quit", description: "Exit Franklin" },
];

/** Suggest only commands that match the current slash-command token. */
export function getSlashCommandSuggestions(
  input: string,
  limit = 100,
): SlashCommandSuggestion[] {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("/")) return [];

  const token = trimmed.split(/\s/, 1)[0].toLowerCase();
  // Once arguments start, the user has selected a command; don't cover the
  // argument they are typing with the command menu.
  if (trimmed.length > token.length && /\s/.test(trimmed[token.length] ?? "")) return [];

  const matches = SLASH_COMMANDS.filter(item => item.command.startsWith(token));
  if (matches.length > 0) return matches.slice(0, limit);

  // A small typo should still reveal nearby valid commands rather than leaving
  // the user with a silent, empty suggestion area.
  return SLASH_COMMANDS.filter(item => item.command.includes(token.slice(1)))
    .slice(0, limit);
}

/** Return a completion only for an incomplete slash token, never a full command. */
export function completePartialSlashCommand(input: string, selectedIndex = 0): string | undefined {
  const token = input.trim();
  if (!token.startsWith("/") || /\s/.test(token)) return undefined;
  const matches = getSlashCommandSuggestions(token);
  if (matches.length === 0 || matches.some(item => item.command === token.toLowerCase())) {
    return undefined;
  }
  return (matches[selectedIndex] ?? matches[0])?.command;
}
