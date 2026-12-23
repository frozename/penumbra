const MODEL_GROUP_FENCED_MESSAGE =
  "model_group_fenced: upstream model execution group is fenced (503 execution_group_fenced)";

function primaryErrorMessage(message: string): string {
  const stderrTailAt = message.indexOf("\n[child stderr tail]");
  return stderrTailAt < 0 ? message : message.slice(0, stderrTailAt);
}

export function isExecutionGroupFencedErrorMessage(message: string): boolean {
  const primary = primaryErrorMessage(message);
  if (!/\b503\b/.test(primary)) return false;
  return (
    /"code"\s*:\s*"execution_group_fenced"/.test(primary) ||
    /\bHTTP 503 execution_group_fenced\b/.test(primary)
  );
}

export function normalizeStructuralDispatchErrorMessage(message: string): string {
  if (message.startsWith("model_group_fenced:")) return message;
  if (isExecutionGroupFencedErrorMessage(message)) return MODEL_GROUP_FENCED_MESSAGE;
  return message;
}

export function isNonRetryableStructuralErrorMessage(message: string): boolean {
  return (
    isExecutionGroupFencedErrorMessage(message) ||
    message.startsWith("model_group_fenced:") ||
    message.startsWith("tool_failure_loop:") ||
    message.startsWith("guard_refusal_loop:") ||
    message.startsWith("no_progress_loop:") ||
    message.startsWith("worktree_missing:") ||
    message.startsWith("daemon_read_policy_mismatch:") ||
    message.startsWith("max_wall_clock_exceeded:") ||
    message.startsWith("max_tokens_exceeded:") ||
    message.startsWith("resume_unsupported:")
  );
}
