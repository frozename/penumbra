export type Subprocess = ReturnType<typeof Bun.spawn>;

/** Signal the subprocess's process group (it is spawned detached), falling back to the leader. */
export function signalSubprocessGroup(proc: Subprocess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* the process group may already be gone */
    }
  }
  try {
    proc.kill(signal);
  } catch {
    /* signal delivery may race with natural exit */
  }
}

export interface StreamRead {
  done: Promise<void>;
  cancel: () => void;
}

/**
 * Read a subprocess pipe as text. `cancel` unblocks `done` when a process outside the
 * killed group (e.g. a setsid grandchild) keeps the pipe open.
 */
export function readStream(
  s: ReadableStream<Uint8Array> | null,
  ingest: (chunk: string) => void,
): StreamRead {
  if (!s) return { done: Promise.resolve(), cancel: (): void => undefined };
  const reader = s.getReader();
  const dec = new TextDecoder();
  const done = (async (): Promise<void> => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        ingest(dec.decode(chunk.value, { stream: true }));
      }
      const tail = dec.decode();
      if (tail) ingest(tail);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* releaseLock may throw if the stream is already finalized */
      }
    }
  })();
  return {
    done,
    cancel: (): void => {
      void reader.cancel().catch(() => undefined);
    },
  };
}

export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function utf8Prefix(bytes: Buffer, limit: number): string {
  let end = Math.min(bytes.length, Math.max(0, limit));
  if (end < bytes.length) {
    while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  }
  return bytes.subarray(0, end).toString("utf8");
}

interface OutputCapture {
  ingest: (chunk: string) => void;
  snapshot: () => { output: string; truncated: boolean };
}

export function createOutputCapture(maxBytes: number, onOverflow: () => void): OutputCapture {
  let buf = "";
  let remaining = maxBytes;
  let truncated = false;
  return {
    ingest(chunk: string): void {
      if (truncated) return;
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (chunkBytes <= remaining) {
        buf += chunk;
        remaining -= chunkBytes;
        return;
      }
      buf += utf8Prefix(Buffer.from(chunk), remaining);
      truncated = true;
      onOverflow();
    },
    snapshot(): { output: string; truncated: boolean } {
      return { output: buf, truncated };
    },
  };
}
