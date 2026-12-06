const MODEL_GROUP_FENCED_MESSAGE =
  "model_group_fenced: upstream model execution group is fenced (503 execution_group_fenced)";

export function isExecutionGroupFencedErrorMessage(message: string): boolean {
  if (!/\b503\b/.test(message)) return false;
  return (
    /"code"\s*:\s*"execution_group_fenced"/.test(message) ||
    /\bHTTP 503 execution_group_fenced\b/.test(message)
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
    message.startsWith("worktree_missing:") ||
    message.startsWith("max_wall_clock_exceeded:") ||
    message.startsWith("max_tokens_exceeded:")
  );
}
