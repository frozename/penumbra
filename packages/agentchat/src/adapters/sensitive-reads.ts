// Credential-shape rules for delegated fs/read_text_file on scoped seats.
// Same patterns as the chain-watch/chain-work/delivery-review source
// exclusion checks (packages/cli/src/commands/chain-watch.ts) so a file a
// chain cannot ship is also a file an external-provider seat cannot read
// back to the provider.

const SENSITIVE_PATH_PATTERN =
  /(?:^|[/_.-])(?:creds?|keys?|tokens?|secrets?|credentials?|fixtures?|dumps?|logs?|env|vendor|generated|profiles?|node_modules)(?:[/_.-]|$)/i;

const SENSITIVE_CONTENT_PATTERN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\b(?:authorization|bearer|password|api[_-]?key|access[_-]?token|client[_-]?secret)\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;

/** `path` is the worktree-relative path the model asked to read. */
export function isSensitiveReadPath(path: string): boolean {
  return SENSITIVE_PATH_PATTERN.test(path);
}

export function hasSensitiveReadContent(text: string): boolean {
  return SENSITIVE_CONTENT_PATTERN.test(text);
}
