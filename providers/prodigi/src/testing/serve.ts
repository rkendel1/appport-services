/**
 * The simulator behind a local HTTP server, for applications whose tests reach Prodigi through a real HTTP path (an
 * application server's egress-checked fetch, with PRODIGI_BASE_URL pointing here). Tests only.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProdigiSimulator, SimulatedProduct } from "./simulator.js";

export interface ServedSimulator {
  /** Base URL, without /v4.0 (prodigiRuntime and localInvoker accept either). */
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function serveSimulator(simulator: ProdigiSimulator): Promise<ServedSimulator> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string") as Array<[string, string]>);
    try {
      const answer = await simulator.fetch({ url: `http://${req.headers.host}${req.url}`, method: req.method, headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
    } catch {
      req.socket.destroy(); // unreachable or lost-after-effect: the caller sees a dropped connection
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, server, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A flat product (print, poster, canvas, frame) whose print area is its size at 300 ppi; cost in the quote's major unit. */
export function simulatedPrint(sku: string, widthIn: number, heightIn: number, cost: number, attributes: Record<string, string[]> = {}, shipsTo = ["US", "CA", "GB", "AU", "IE", "DE", "FR", "NL"]): SimulatedProduct {
  const names = Object.keys(attributes);
  const combos: Array<Record<string, string>> = names.length ? attributes[names[0]!]!.map((v) => ({ [names[0]!]: v })) : [{}];
  return { sku, description: sku, dimensions: { width: widthIn, height: heightIn, units: "in" }, attributes, variants: combos.map((a) => ({ attributes: a, shipsTo, area: [Math.round(widthIn * 300), Math.round(heightIn * 300)] as [number, number] })), cost, fulfillmentCountry: "US" };
}
