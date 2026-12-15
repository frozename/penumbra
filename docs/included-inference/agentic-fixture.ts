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

const steps = JSON.parse(process.argv[2]) as Array<Call | { parallel: Call[] }>;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const parsed =
    request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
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
  } else {
    requests.push(await one(step));
  }
}

console.log(JSON.stringify(requests));
