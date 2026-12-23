/**
 * The board: what a person watches. It decides nothing. The station it shows is read over AppPort with a token that may
 * only look, the runs come from Activepieces, the rest from the business database. Its buttons do what a person at the
 * floor could: put a package down (simulator only), turn the override (simulator only), answer an approval, ask.
 */
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const PAGE = new URL("./board.html", import.meta.url);

export async function startBoard({ floor, activepieces, database, assistant, simulator, secret, port = 0, bind = "127.0.0.1" }) {
  const watchers = new Set();
  const notifications = [];
  const operations = [];
  let cursor, latest = "", stopped = false, n = 0;

  const use = async (name, input) => {
    const response = await fetch(`${floor.url}/appport`, {
      method: "POST", headers: { authorization: `Bearer ${floor.tokens.board}`, "content-type": "application/json" },
      body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: `board-${process.pid}-${++n}`, capability: { name, version: 1 }, input }), signal: AbortSignal.timeout(5000),
    }).then((r) => r.json());
    if (!response.ok) throw new Error(`${name}: ${response.error.code} ${response.error.message}`);
    return response.output;
  };
  const rows = async (query) => (await database.query(query)).rows;

  const manifest = await fetch(`${floor.url}/appport/manifest`).then((r) => r.json());
  const meaning = manifest.attributes["appport.integration/1"].capabilities;
  const capabilities = manifest.capabilities.filter((c) => !c.name.startsWith("appport.")).map((c) => ({ name: c.name, description: c.description, effect: meaning[`${c.name}@1`]?.effects?.[0]?.type ?? c.effect, permissions: c.authorization }));
  const flowNames = new Map((await activepieces.get(`/flows?projectId=${activepieces.projectId}&limit=100`)).data.map((flow) => [flow.id, flow.version.displayName]));

  async function snapshot() {
    const page = await use("appport.events.read", cursor ? { cursor } : { from: "earliest" });
    cursor = page.cursor;
    for (const { event, eventId, timestamp, payload } of page.events) {
      // A capability of the provider's own that nobody but a program calls is not news; a reading every two seconds is not either.
      if (event.name === "physical.state.reported") continue;
      operations.push({ id: eventId, at: timestamp, name: event.name, payload: payload.data ?? payload });
    }
    operations.splice(0, operations.length - 80);
    const station = await use("physical.resources.state", { resource: "station-1" });
    const [packages, decisions, journal, steps, products, runs] = await Promise.all([
      rows("select p.code, p.status, p.status_reason, p.updated_at, p.label_says, o.id as order_id, o.customer, o.status as order_status, o.value_usd, o.ship_to, o.note, s.name as product from fulfillment.packages p left join fulfillment.orders o on o.id = p.order_id left join fulfillment.products s on s.sku = p.sku order by p.code"),
      rows("select * from fulfillment.decisions order by created_at desc limit 12"),
      rows("select id, at, package, kind, summary from fulfillment.journal order by id desc limit 40"),
      rows("select id, at, session, package, step, tool, detail from fulfillment.assistant_steps order by id desc limit 40"),
      rows("select sku, name, on_hand from fulfillment.products order by name"),
      activepieces.get(`/flow-runs?projectId=${activepieces.projectId}&limit=12`),
    ]);
    return {
      simulated: simulator !== undefined, assistant: assistant.present, application: manifest.application, capabilities, operations, packages, decisions, journal, steps, products, notifications,
      station: { availability: station.availability, ...Object.fromEntries(Object.entries(station.properties).map(([name, reading]) => [name, reading.value])) },
      runs: runs.data.map(({ id, flowId, status, startTime, finishTime, created }) => ({ id, flow: flowNames.get(flowId) ?? "Another flow", status, at: startTime ?? created, finished: finishTime ?? null })),
    };
  }
  const loop = (async () => {
    while (!stopped) {
      if (watchers.size > 0) {
        const next = await snapshot().then(JSON.stringify, (error) => JSON.stringify({ problem: error.message }));
        if (next !== latest) { latest = next; for (const res of watchers) res.write(`data: ${next}\n\n`); }
      }
      await sleep(400);
    }
  })();

  const toStation = simulator && ((action, body) => fetch(`${simulator.url}/${action}`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json()));
  const actions = {
    ...(toStation ? { "/place": (body) => toStation("place", body), "/override": (body) => toStation("override", body), "/power": (body) => toStation("power", body) } : {}),
    ...Object.fromEntries(["/ask", "/use"].map((path) => [path, (body) => fetch(`${assistant.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify(body) }).then((r) => r.json())])),
    async "/answer"({ decision, approve }) {
      const [found] = (await database.query("select approval_link from fulfillment.decisions where id = $1 and approved is null", [decision])).rows;
      if (!found?.approval_link) throw new Error("Nobody is waiting for that answer");
      const response = await fetch(`${found.approval_link}?action=${approve === true ? "approve" : "disapprove"}`, { method: "POST" });
      if (!response.ok) throw new Error(`Activepieces answered ${response.status}`);
      return { answered: true };
    },
  };
  const mine = Buffer.from(`Bearer ${secret}`);
  const server = createServer(async (req, res) => {
    const answer = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "GET" && req.url === "/") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(PAGE));
    if (req.method === "GET" && req.url === "/feed") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      if (latest) res.write(`data: ${latest}\n\n`);
      watchers.add(res);
      req.on("close", () => watchers.delete(res));
      return undefined;
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method === "POST" && req.url === "/notifications") {
      const given = Buffer.from(req.headers.authorization ?? "");
      if (given.length !== mine.length || !timingSafeEqual(given, mine)) return answer(401, {});
      notifications.unshift({ at: new Date().toISOString(), ...JSON.parse(text) });
      notifications.length = Math.min(notifications.length, 10);
      return answer(200, { received: true });
    }
    // A page on another site can post here from the same browser; it cannot send JSON without asking first, and is not told yes.
    const action = req.method === "POST" && req.headers["content-type"] === "application/json" ? actions[req.url] : undefined;
    if (!action) return answer(404, {});
    return action(JSON.parse(text)).then((body) => answer(200, body), (error) => answer(409, { error: error.message }));
  });
  server.requestTimeout = 0;
  await new Promise((resolve) => server.listen(port, bind, resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, snapshot, notifications, async close() { stopped = true; await loop; for (const res of watchers) res.end(); server.closeAllConnections(); server.close(); } };
}
