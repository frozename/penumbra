import type { Services } from "@penumbra/core";

import { sseCallbackStream } from "./_sse.js";
import { attachIsolationContextToRow } from "./isolation-requirement.js";

export function handoffsEventsRoute(_req: Request, services: Services): Response {
  return sseCallbackStream({
    start(write) {
      const off = services.handoffEvents.subscribe((row) => {
        // #713: workers dispatch from this stream, so every row leaves the
        // daemon carrying the same isolation fields the list and :id routes
        // attach, through the same helper.
        write(
          `event: handoff\ndata: ${JSON.stringify(attachIsolationContextToRow(services, row))}\n\n`,
        );
      });
      // Initial comment so clients know the connection is live (some HTTP buffers need a flush).
      write(": ok\n\n");
      return off;
    },
  });
}
