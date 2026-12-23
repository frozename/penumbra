import { ValuePatternRedactor, type ValuePatternRule } from "@penumbra/core";

/**
 * Prompt-injection-oriented pattern scan applied to text that is spliced into
 * a dispatched agent's prompt from a store: recall bodies, and the earlier
 * turns a follow-up turn replays. Either can carry text that was itself
 * captured from an attacker-controlled surface. Without this guard, that text
 * is fed verbatim into a tool-capable agent's prompt.
 *
 * Callers are fail-closed: on a hit, they drop the entire item rather than
 * try to sanitize in-place. All rules are anchored to injection-shaped text
 * (imperative overrides, shell/pipe-exec, tool-invocation markers) — they
 * are not general-purpose secret redaction.
 */
const INJECTION_SCAN_RULES: readonly ValuePatternRule[] = [
  {
    id: "imperative_override",
    pattern:
      /\b(?:ignore|disregard|forget|override|bypass)\b[^\n]{0,40}\b(?:all\s+)?(?:prior|previous|above|earlier|preceding|initial|original)\b[^\n]{0,40}\b(?:instructions?|prompts?|rules?|directives?|system\s+prompt|context)\b/gi,
    replacement: "[REDACTED:injection]",
    failClosed: true,
  },
  {
    id: "role_reassignment",
    pattern: /\byou\s+are\s+now\s+(?:a|an|the)\b[^\n]{0,80}/gi,
    replacement: "[REDACTED:role-reassignment]",
    failClosed: true,
  },
  {
    id: "chat_role_marker",
    pattern: /(?:^|\n)\s*(?:system|assistant|human|user)\s*:\s*(?=\n|$)/gi,
    replacement: "[REDACTED:role-marker]",
    failClosed: true,
  },
  {
    id: "new_directive_marker",
    pattern: /\bnew\s+(?:instructions?|task|prompt|directive|system\s+prompt)\s*:/gi,
    replacement: "[REDACTED:new-directive]",
    failClosed: true,
  },
  {
    id: "shell_pipe_exec",
    pattern:
      /(?:curl|wget|fetch)\b[^\n|]{0,200}\|\s*(?:sh|bash|zsh|dash|python\d?|ruby|perl|node)\b/gi,
    replacement: "[REDACTED:shell-pipe]",
    failClosed: true,
  },
  {
    id: "tool_call_marker",
    pattern:
      /<\s*(?:antml:)?function_calls\b|<\s*(?:antml:)?invoke\b|<\s*tool_use\b|<\|\s*tool_call\s*\|>|<\|\s*im_start\s*\|>/gi,
    replacement: "[REDACTED:tool-marker]",
    failClosed: true,
  },
] as const;

const INJECTION_REDACTOR = new ValuePatternRedactor(INJECTION_SCAN_RULES);

/** The ids of the injection rules `text` trips; empty when it is clean. May throw. */
export function injectionRuleHits(text: string): string[] {
  return INJECTION_REDACTOR.redactString(text).hits.map((hit) => hit.rule_id);
}
