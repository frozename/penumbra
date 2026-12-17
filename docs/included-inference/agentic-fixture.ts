// Test driver for agentic-preload.test.ts. Installs a fake upstream fetch that
// echoes the injected `project` back in the response, imports the preload (which
// wraps the fake), then performs the call list on argv[2]. A {"parallel": [...]}
// entry awaits Promise.all. Prints JSON results on stdout.

type Call = {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  sleep_ms?: number;
  headers?: Record<string, string>;
};

type StreamProbe = {
  stream: {
    probe: Call;
    overlap: Call;
    release: "cancel" | "error";
    after: Call;
  };
};

type AbortProbe = {
  abort: {
    probe: Call;
    after: Call;
  };
};

// Snapshot of how many requests reached the fake relay so far, so a test can
// prove a refused POST never left the process.
type CountProbe = { upstream_calls: true };

const steps = JSON.parse(process.argv[2]) as Array<
  Call | { parallel: Call[] } | StreamProbe | AbortProbe | CountProbe
>;

// Test-only switch, independent of the preload's own flags: echo the nonce
// header the preload sent so tests can observe its presence or absence.
const echoNonce = process.env.PENUMBRA_TEST_ECHO_NONCE === "1";

let upstreamCalls = 0;

// body.stream === "open": one chunk, then the stream stays open (SSE-like).
// body.stream === "error": one chunk, then the stream errors.
// Both honor an aborted request signal the way a real fetch does: the body
// read rejects after the abort lands.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  if (request.signal?.aborted === true) throw request.signal.reason ?? new Error("aborted");
  upstreamCalls += 1;
  const parsed =
    request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
  const mode = parsed.stream;
  const extra: Record<string, unknown> = {};
  if (echoNonce) extra.nonce_header = request.headers.get("x-penumbra-dispatch-nonce");
  if (mode === "open" || mode === "error") {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([104, 105]));
        if (mode === "error") {
          setTimeout(() => controller.error(new Error("upstream stream broke")), 5);
        }
        const signal = request.signal;
        if (signal !== null) {
          signal.addEventListener(
            "abort",
            () => controller.error(new Error("request aborted")),
            { once: true },
          );
        }
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  return new Response(JSON.stringify({ ok: true, project: parsed.project ?? null, ...extra }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

await import("./agentic-preload.ts");

const requests: Array<Record<string, unknown>> = [];

async function one(call: Call): Promise<Record<string, unknown>> {
  if (call.sleep_ms !== undefined) await Bun.sleep(call.sleep_ms);
  const { method, path, body } = call;
  try {
    const response = await fetch(path, {
      method,
      headers: { "content-type": "application/json", ...call.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text };
  } catch (error) {
    return { error: String(error) };
  }
}

for (const step of steps) {
  if ("upstream_calls" in step) {
    requests.push({ upstream_calls: upstreamCalls });
  } else if ("parallel" in step) {
    requests.push({ parallel: await Promise.all(step.parallel.map(one)) });
  } else if ("stream" in step) {
    const probe = step.stream;
    const held = await fetch(probe.probe.path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(probe.probe.body),
    });
    const reader = held.body?.getReader();
    if (reader === undefined) throw new Error("probe response had no body");
    const firstChunk = await reader.read();
    // Headers are in hand and one chunk arrived, but the body has NOT
    // terminated: a second POST must still be refused.
    const overlap = await one(probe.overlap);
    if (probe.release === "cancel") {
      await reader.cancel();
    } else {
      try {
        await reader.read();
      } catch {
        // the pumped stream propagated the upstream error
      }
      await Bun.sleep(5);
    }
    const after = await one(probe.after);
    requests.push({
      stream: {
        first_chunk: firstChunk.done === false,
        overlap,
        release: probe.release,
        after,
      },
    });
  } else if ("abort" in step) {
    const { probe: probeCall, after: afterCall } = step.abort;
    const controller = new AbortController();
    const started = Date.now();
    const held = await fetch(probeCall.path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(probeCall.body),
      signal: controller.signal,
    });
    const reader = held.body?.getReader();
    if (reader === undefined) throw new Error("probe response had no body");
    const firstChunk = await reader.read();
    const callsBeforeAbort = upstreamCalls;
    controller.abort();
    let abortError: string | null = null;
    try {
      await reader.read();
    } catch (error) {
      abortError = String(error);
    }
    const settledMs = Date.now() - started;
    // Yield to the event loop so a retry the preload might have fired after
    // the abort lands at the fake relay before the counter is snapshotted;
    // without the yield, "no second request" would race the thing it excludes.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    const callsAfterAbort = upstreamCalls;
    const after = await one(afterCall);
    requests.push({
      abort: {
        first_chunk: firstChunk.done === false,
        abort_error: abortError,
        settled_ms: settledMs,
        calls_before_abort: callsBeforeAbort,
        calls_after_abort: callsAfterAbort,
        after,
      },
    });
  } else {
    requests.push(await one(step));
  }
}

console.log(JSON.stringify(requests));
