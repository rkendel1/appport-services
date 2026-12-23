/** Keeps taking events for as long as the application runs. */
import { defineComponent } from "@feltdb/feltkit/server";

export default defineComponent((ctx) => {
  let stopped = false;
  let problem: string | undefined;
  const loop = (async () => {
    while (!stopped) {
      try {
        await ctx.call("ingest:take", { waitMs: 2_000 });
        problem = undefined;
      } catch (error) {
        if (stopped) return;
        problem = (error as Error).message;
        ctx.log.warn(`events are not being taken: ${problem}`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  })();
  return {
    request: (_request, response) => void response.writeHead(404).end(),
    health: () => (problem ? { state: "degraded", detail: problem } : { state: "ready" }),
    close: async () => { stopped = true; await loop; },
  };
});
