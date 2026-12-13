// Pi owns the ACP session. Only the trusted Penumbra client can authorize another model turn.
export default function work(pi: any) {
  const gate = (globalThis as any).__penumbraWorkGate;
  if (!gate) return;
  let checked = false,
    active = false;
  pi.on("context", async (event: any) => {
    if (!checked) {
      checked = true;
      const message = event.messages.at(-1);
      const text =
        typeof message?.content === "string" ? message.content : message?.content?.[0]?.text;
      if (message?.role === "user" && typeof text === "string" && text.startsWith("PENUMBRA_WORK_"))
        active = await gate.open(text);
    }
    if (active)
      return {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: gate.current() }],
            timestamp: Date.now(),
          },
        ],
      };
  });
  pi.on("turn_end", async (event: any) => {
    if (
      !active ||
      event.outcome !== "completed" ||
      event.toolResults.length ||
      event.message.stopReason !== "stop"
    )
      return;
    const text = event.message.content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("");
    if (await gate.complete(text))
      return {
        continue: true,
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: "penumbra-result",
            content: "Continue with the authorized local result.",
            display: false,
          },
        ],
      };
  });
}
