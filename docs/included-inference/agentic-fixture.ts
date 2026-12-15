// Test driver for agentic-preload.test.ts. Installs a fake upstream fetch that
// echoes the injected `project` back in the response, imports the preload (which
// wraps the fake), then performs the call list on argv[2]. A {"parallel": [...]}
// entry awaits Promise.all. Prints JSON results on stdout.

type Call = {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  sleep_ms?: number;
};

type StreamProbe = {
  stream: {
    probe: Call;
    overlap: Call;
    release: "cancel" | "error";
    after: Call;
  };
};

const steps = JSON.parse(process.argv[2]) as Array<Call | { parallel: Call[] } | StreamProbe>;

// body.stream === "open": one chunk, then the stream stays open (SSE-like).
// body.stream === "error": one chunk, then the stream errors.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const parsed =
    request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
  const mode = parsed.stream;
  if (mode === "open" || mode === "error") {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([104, 105]));
        if (mode === "error") {
          setTimeout(() => controller.error(new Error("upstream stream broke")), 5);
        }
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  return new Response(JSON.stringify({ ok: true, project: parsed.project ?? null }), {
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
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text };
  } catch (error) {
    return { error: String(error) };
  }
}

for (const step of steps) {
  if ("parallel" in step) {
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
  } else {
    requests.push(await one(step));
  }
}

console.log(JSON.stringify(requests));
