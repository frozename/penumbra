// Single owner of the secret-shape patterns consumed by chain-watch,
// delivery-review, and the delegated fs/read_text_file gate. Two policies
// share these primitives:
//
// - ship exclusion (chain cannot ship a file whose name/content matches):
//   frozen behavior, kept byte-identical to the original inline copies.
// - delegated read gate (an external-provider seat cannot read a file back
//   to the provider): recalibrated to structural secret shapes only — bare
//   keywords (bearer/password/authorization/…) and email addresses were
//   removed because they over-denied ordinary source.
//
// Read-gate patterns use bounded quantifiers so a scan is linear-time on
// pathological input; unbounded quantified classes are a regex backtracking
// DoS on dense lines.

const SHIP_PATH_SEGMENT =
  "(?:^|[/_.-])(?:creds?|keys?|tokens?|secrets?|credentials?|fixtures?|dumps?|logs?|env|vendor|generated|profiles?|node_modules)(?:[/_.-]|$)";

const SHIP_TOKEN_PREFIX = "(?:sk-|gh[pousr]_|github_pat_|AKIA)";

const SHIP_CONTENT =
  "-----BEGIN [^\\n]*PRIVATE KEY|\\b" +
  SHIP_TOKEN_PREFIX +
  "[\\w-]{12,}|\\b(?:authorization|bearer|password|api[_-]?key|access[_-]?token|client[_-]?secret)\\b|[\\w.+-]+@[\\w.-]+\\.[a-z]{2,}";

/** Frozen ship-exclusion path policy (chain-watch `checkSources`, read-gate legacy). */
export const SHIP_EXCLUDED_PATH_REGEX = new RegExp(SHIP_PATH_SEGMENT, "i");

/** Frozen ship-exclusion content policy (chain-watch, delivery-review, read-gate legacy). */
export const SHIP_EXCLUDED_CONTENT_REGEX = new RegExp(SHIP_CONTENT, "i");

export function isShipExcludedPath(name: string): boolean {
  return SHIP_EXCLUDED_PATH_REGEX.test(name);
}

export function isShipExcludedContent(source: string): boolean {
  return SHIP_EXCLUDED_CONTENT_REGEX.test(source);
}

// Recalibrated read-gate path additions: dotfile credential stores, cloud/CI
// credential locations, key material, and terraform variable files.
const READ_GATE_EXTRA_PATH =
  "(?:^|[/_.-])(?:\\.npmrc|\\.yarnrc|\\.envrc|\\.netrc|id_(?:rsa|ed25519)[a-z0-9-]*)(?:[/_.-]||$)" +
  "|(?:^|/)\\.aws/" +
  "|(?:^|/)\\.docker/config\\.json$" +
  "|\\.(?:tfvars|pem|p12)$";

const SENSITIVE_READ_PATH_REGEX = new RegExp(`${SHIP_PATH_SEGMENT}|${READ_GATE_EXTRA_PATH}`, "i");

const READ_GATE_CONTENT =
  "-----BEGIN [^\\n]{0,64}PRIVATE KEY" +
  "|\\b" +
  SHIP_TOKEN_PREFIX +
  "[\\w-]{12,256}" +
  "|\\bglpat-[A-Za-z0-9_-]{8,64}" +
  "|\\bxox[abp]-[A-Za-z0-9-]{8,128}" +
  "|\\bAIza[0-9A-Za-z_-]{10,64}" +
  "|\\bsk_(?:live|test)_[A-Za-z0-9]{8,128}" +
  "|\\bnpm_[A-Za-z0-9]{8,128}" +
  "|\\beyJ[A-Za-z0-9_-]{8,256}\\.[A-Za-z0-9_-]{8,256}" +
  "|secret[_-]?access[_-]?key\\s*[:=]" +
  "|\\bauthToken\\b\\s*[:=]";

const SENSITIVE_READ_CONTENT_REGEX = new RegExp(READ_GATE_CONTENT, "i");

/** Content reads above this size fail closed instead of being scanned. */
export const SENSITIVE_READ_SCAN_MAX_BYTES = 4 * 1024 * 1024;

/** Worktree-relative path the model asked to read; denies credential stores. */
export function isSensitiveReadPath(path: string): boolean {
  return SENSITIVE_READ_PATH_REGEX.test(path);
}

export function hasSensitiveReadContent(text: string): boolean {
  return SENSITIVE_READ_CONTENT_REGEX.test(text);
}
