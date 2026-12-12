import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";

import {
  shellArgvMayWriteFiles,
  shellCommandMayWriteFiles,
} from "@src/permissions/shell-write-detector.js";

describe("shellCommandMayWriteFiles", () => {
  test.each([
    ["bun test x 2>&1 | tail -5", false],
    ["tsc --noEmit", false],
    ["node -e 1", false],
    ["python3 -c 'print(1)'", false],
    ["grep -n needle src/index.ts | sort -u > /tmp/a.txt; wc -l < /tmp/a.txt", false],
    ["echo probe | tee /tmp/a.txt", false],
    ["git status --short", false],
    ["echo changed > packages/src/index.ts", true],
    ["echo changed >> packages/src/index.ts", true],
    ["echo probe | tee packages/out.txt", true],
    ["sed -i 's/a/b/' packages/src/index.ts", true],
    ["mv before after", true],
    ["cp before after", true],
    ["rm stale-file", true],
    ["nohup rm x", true],
    ["stdbuf -oL rm x", true],
    ["nohup ls", false],
    ["git checkout -- packages/src/index.ts", true],
    ["git apply patch.diff", true],
    ["tar -tf artifact.tar", false],
    ["tar -xOf artifact.tar packages/src/index.ts", false],
    ["tar -xf artifact.tar", true],
    ["gzip -c packages/src/index.ts", false],
    ["gzip --list packages/src/index.ts.gz", false],
    ["gzip packages/src/index.ts", true],
    ["ar t archive.a", false],
    ["ar x archive.a", true],
    ["cpio -it < archive.cpio", false],
    ["cpio -i < archive.cpio", true],
    ["dd if=packages/src/index.ts", false],
    ["dd if=packages/src/index.ts of=/tmp/probe.bin", false],
    ["dd if=packages/src/index.ts of=packages/probe.bin", true],
    ["patch --dry-run -i patch.diff", false],
    ["patch -i patch.diff", true],
    ["rsync --dry-run -a before/ after/", false],
    ["rsync -a before/ after/", true],
    ["unzip -l artifact.zip", false],
    ["unzip artifact.zip", true],
    ["7z l artifact.7z", false],
    ["7z x artifact.7z", true],
    ["bash -c 'echo changed > packages/src/index.ts'", true],
    ["env PENUMBRA_PROBE=1 sed -i 's/a/b/' packages/src/index.ts", true],
    ["nice -n 5 sed -i 's/a/b/' packages/src/index.ts", true],
    ["timeout 30 sed -i 's/a/b/' packages/src/index.ts", true],
    ["printf '%s\n' packages/src/index.ts | xargs rm", true],
    ["npx prettier --write packages/src/index.ts", true],
    ["bunx eslint --fix packages/src/index.ts", true],
    ["env PENUMBRA_PROBE=1 nice -n 5 timeout 30 npx prettier --write packages/src/index.ts", true],
  ])("%s", (command, expected) => {
    expect(shellCommandMayWriteFiles(command)).toBe(expected);
  });

  test("in-place editors and find actions count only non-temporary targets", () => {
    expect(shellCommandMayWriteFiles("perl -pi -e 's/a/b/' packages/src/index.ts")).toBe(true);
    expect(shellCommandMayWriteFiles("perl -pi -e 's/a/b/' /tmp/probe.txt")).toBe(false);
    expect(shellCommandMayWriteFiles("ruby -i -pe 'sub(/a/, \"b\")' packages/src/index.ts")).toBe(
      true,
    );
    expect(shellCommandMayWriteFiles("ruby -i -pe 'sub(/a/, \"b\")' /tmp/probe.txt")).toBe(false);
    expect(shellCommandMayWriteFiles("find packages -name '*.tmp' -delete")).toBe(true);
    expect(shellCommandMayWriteFiles("find /tmp -name '*.tmp' -delete")).toBe(false);
    expect(shellCommandMayWriteFiles("find -L packages -name '*.tmp' -delete")).toBe(true);
    expect(shellCommandMayWriteFiles("find -L /tmp -name '*.tmp' -delete")).toBe(false);
    expect(shellCommandMayWriteFiles("find packages -name '*.tmp' -exec rm {} \\;")).toBe(true);
    expect(shellCommandMayWriteFiles("find /tmp -name '*.tmp' -exec rm {} \\;")).toBe(false);
  });

  test("argv probes stay read-only while shell writes and file mutations count", () => {
    expect(shellArgvMayWriteFiles(["bun", "test", "x"])).toBe(false);
    expect(shellArgvMayWriteFiles(["tee", "/tmp/probe.txt"])).toBe(false);
    expect(shellArgvMayWriteFiles(["tee", "packages/out.txt"])).toBe(true);
    expect(shellArgvMayWriteFiles(["mv", "before", "after"])).toBe(true);
    expect(shellArgvMayWriteFiles(["bash", "-c", "echo changed > packages/out.txt"])).toBe(true);
    expect(shellArgvMayWriteFiles(["env", "A=1", "mv", "before", "after"])).toBe(true);
    expect(shellArgvMayWriteFiles(["nice", "-n", "5", "mv", "before", "after"])).toBe(true);
    expect(shellArgvMayWriteFiles(["timeout", "30", "mv", "before", "after"])).toBe(true);
    expect(shellArgvMayWriteFiles(["xargs", "rm"])).toBe(true);
    expect(shellArgvMayWriteFiles(["npx", "prettier", "--write", "packages/out.txt"])).toBe(true);
    expect(shellArgvMayWriteFiles(["bunx", "eslint", "--fix", "packages/out.txt"])).toBe(true);
  });

  test("treats the platform temporary directory like /tmp", () => {
    const target = path.join(os.tmpdir(), "penumbra-probe.txt").replaceAll("\\", "/");
    expect(shellCommandMayWriteFiles(`echo probe > ${target}`)).toBe(false);
  });

  test("does not treat a /tmp escape as temporary", () => {
    expect(shellCommandMayWriteFiles("echo probe > /tmp/../workspace-file")).toBe(true);
  });
});
