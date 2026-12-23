/**
 * The same pumps behind an HTTP gateway: `GET /<pump>` reads one, `POST /<pump>/commands` asks it to act.
 *
 *   GATEWAY_LOGIN="Bearer secret" PORT=4800 node devices/gateway.mjs
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export async function startGateway(login, { port = 0, ids = ["pump-1", "pump-2", "pump-9"] } = {}) {
  const pumps = new Map(ids.map((id) => [id, { id, rpm: 1450, bearingC: null, commands: [], answers: true, stuck: false }]));
  const seen = new Set();
  const server = createServer(async (req, res) => {
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.headers.authorization !== login) return json(401, {});
    const [, id, commands] = new URL(req.url, "http://x").pathname.split("/");
    const pump = pumps.get(id);
    if (!pump) return json(404, {});
    if (req.method === "GET") return json(200, { rpm: pump.rpm, bearing: { c: pump.bearingC ?? 40 + pump.rpm / 60 }, ts: new Date().toISOString() });
    if (commands !== "commands") return json(405, {});
    let text = "";
    for await (const chunk of req) text += chunk;
    const command = JSON.parse(text);
    if (!seen.has(command.id) && Date.parse(command.expiresAt) >= Date.now()) {
      seen.add(command.id);
      pump.commands.push(command);
      if (command.capability === "setSpeed" && !pump.stuck) pump.rpm = command.input.rpm;
    }
    if (!pump.answers) return;
    return json(200, { id: command.id, status: "completed", output: { rpm: pump.stuck ? command.input.rpm : pump.rpm } });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, pump: (id) => pumps.get(id), stop: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { url } = await startGateway(process.env.GATEWAY_LOGIN ?? "Bearer secret", { port: Number(process.env.PORT ?? 4800) });
  console.log(`gateway is at ${url}`);
}
