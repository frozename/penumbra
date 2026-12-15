import { describe, expect, test } from "bun:test";

import {
  hasSensitiveReadContent,
  isSensitiveReadPath,
  isShipExcludedContent,
  isShipExcludedPath,
  SENSITIVE_READ_SCAN_MAX_BYTES,
} from "@src/redaction/secret-shapes.js";

describe("ship-exclusion path policy (frozen)", () => {
  test("denies the credential-shaped segments every consumer already denies", () => {
    for (const p of [
      ".env",
      ".env.local",
      "config/credentials.json",
      "src/secrets/app.ts",
      "vendor/pkg/index.ts",
      "logs/daemon.log",
      "fixtures/prod.json",
      "keys/id_rsa",
      "tokens/refresh",
      "profiles/default",
      "node_modules/x/index.js",
      "dumps/prod.sql",
      "generated/client.ts",
      "docs/key-rotation.md",
      "src/utils/env.ts.bak",
    ]) {
      expect(isShipExcludedPath(p)).toBe(true);
    }
  });

  test("allows ordinary source paths", () => {
    for (const p of [
      "src/index.ts",
      "packages/core/src/environment.ts",
      "README.md",
      "src/tokenize.ts",
    ]) {
      expect(isShipExcludedPath(p)).toBe(false);
    }
  });
});

describe("ship-exclusion content policy (frozen)", () => {
  test("denies the shapes every consumer already denies", () => {
    for (const c of [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
      "const k = 'ghp_abcdefghijklmnop';",
      "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer abc.def",
      "contact ops@example.com",
      "api_key: 1234567890",
      "the bearer of bad news",
    ]) {
      expect(isShipExcludedContent(c)).toBe(true);
    }
  });

  test("does not deny the structural signals the ship policy never covered", () => {
    for (const c of [
      "glpat-abcdefghijklmnop",
      "xoxb-" + "123456789012-abcdefghijklmnop",
      "AIzaSyAabcdefghijabcdefghij",
      "sk_" + "live_abcdefghijklmnopqrst",
      "npm_abcdefghijklmnopqrst",
      "eyJhbGciOi.eyJzdWIiOjF9",
    ]) {
      expect(isShipExcludedContent(c)).toBe(false);
    }
  });

  test("allows ordinary source text", () => {
    for (const c of [
      "export function tokenize(input: string): string[] { return input.split(' '); }",
      "# Environment setup\nRun `bun install` first.",
    ]) {
      expect(isShipExcludedContent(c)).toBe(false);
    }
  });
});

describe("delegated read-gate path policy (recalibrated)", () => {
  test("keeps every segment the ship policy denies", () => {
    for (const p of [
      ".env",
      ".env.local",
      "config/credentials.json",
      "src/secrets/app.ts",
      "vendor/pkg/index.ts",
      "logs/daemon.log",
      "keys/id_rsa",
      "tokens/refresh",
      "node_modules/x/index.js",
    ]) {
      expect(isSensitiveReadPath(p)).toBe(true);
    }
  });

  test("denies the recalibration segments", () => {
    for (const p of [
      ".npmrc",
      "nested/.npmrc",
      ".yarnrc",
      ".envrc",
      ".netrc",
      "home/.aws/config",
      ".aws/credentials",
      "docker/config.json/.docker/config.json",
      ".docker/config.json",
      "terraform/prod.tfvars",
      "secrets.pem",
      "certs/server.p12",
      "id_rsa",
      "id_rsa.pub",
      "ssh/id_ed25519",
      "id_ed25519_sk",
    ]) {
      expect(isSensitiveReadPath(p)).toBe(true);
    }
  });

  test("requires a delimiter or end after the read-gate extra segments", () => {
    for (const p of [".npmrc", "nested/.npmrc", ".npmrc.local", ".netrc", "id_rsa"]) {
      expect(isSensitiveReadPath(p)).toBe(true);
    }
    for (const p of ["..npmrcx", "x..netrcz", "dir/..yarnrcq"]) {
      expect(isSensitiveReadPath(p)).toBe(false);
    }
  });

  test("allows ordinary source paths the bare rules over-denied before", () => {
    for (const p of [
      "src/index.ts",
      "src/tokenize.ts",
      "packages/core/src/environment.ts",
      "README.md",
      "docs/authorization-guide.md",
      "src/services/tokenService.ts",
    ]) {
      expect(isSensitiveReadPath(p)).toBe(false);
    }
  });
});

describe("delegated read-gate content policy (recalibrated)", () => {
  test("denies private-key headers and provider token shapes", () => {
    for (const c of [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl",
      "const k = 'ghp_abcdefghijklmnop';",
      "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
      "OPENAI_KEY=sk-abcdefghijklmnopqrst",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(true);
    }
  });

  test("denies the structural provider signals", () => {
    for (const c of [
      "GITLAB=glpat-abcdefghijklmnop",
      "slack: xoxb-" + "123456789012-abcdefghijklmnop",
      "gcp: AIzaSyAabcdefghijabcdefghij",
      "STRIPE=sk_" + "live_abcdefghijklmnopqrst",
      "STRIPE_TEST=sk_" + "test_abcdefghijklmnopqrst",
      "NPM_TOKEN=npm_abcdefghijklmnopqrst",
      "token=" + "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "aws_secret_access_key=" + "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "authToken: abcdefghijklmnop",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(true);
    }
  });

  test("allows bare keywords and emails the old gate over-denied", () => {
    for (const c of [
      "Authorization: Bearer abc.def",
      "contact ops@example.com",
      "api_key: 1234567890",
      "the bearer of bad news",
      "password: hunter2 is a weak example",
      "client_secret rotation is documented in docs/auth.md",
      "export function tokenize(input: string): string[] { return input.split(' '); }",
      "# Environment setup\nRun `bun install` first.",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(false);
    }
  });
});

describe("read-gate scanner safety", () => {
  test("pathological dense lines stay linear-time", () => {
    // The retired content pattern scanned `[\w.+-]+@...` from every offset,
    // which is quadratic on dense class runs. Bound the wall time generously
    // for CI noise but far below what the old pattern needs on this input.
    const dense = "a".repeat(200_000);
    const start = Date.now();
    expect(hasSensitiveReadContent(dense)).toBe(false);
    expect(Date.now() - start).toBeLessThan(2_000);

    const denseToken = `sk-${"b".repeat(200_000)}`;
    const startToken = Date.now();
    expect(hasSensitiveReadContent(denseToken)).toBe(true);
    expect(Date.now() - startToken).toBeLessThan(2_000);
  });

  test("scan budget constant is exported and positive", () => {
    expect(SENSITIVE_READ_SCAN_MAX_BYTES).toBeGreaterThan(0);
  });
});
