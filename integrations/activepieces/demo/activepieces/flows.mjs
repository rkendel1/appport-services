/** The flows of the floor. What decides and what moves anything is all here, and all of it can be opened in the editor. */
import { code, piece, router, trigger } from "./steps.mjs";
import { newRequest, policy, proposal, rule, settle } from "./policy.mjs";

const POSTGRES = "@activepieces/piece-postgres";
const SUBFLOWS = "@activepieces/piece-subflows";
const APPROVAL = "@activepieces/piece-approval";
const HTTP = "@activepieces/piece-http";
const MCP = "@activepieces/piece-mcp";
const WEBHOOK = "@activepieces/piece-webhook";
const DELAY = "@activepieces/piece-delay";
/** How long the assistant has. After it the rule decides, and a proposal that comes later finds the package gone. */
const PATIENCE_SECONDS = 180;

const RECORD = `select p.code, p.status, p.status_reason, p.quantity, p.label_says, p.order_id, o.customer, o.status as order_status, o.value_usd, o.ship_to, o.note, p.sku, s.name as product, s.on_hand,
  exists (select from fulfillment.journal this join fulfillment.journal later on later.package = p.code and later.kind = 'arrived' and later.id > this.id where this.event_id = $2) as put_down_again
from fulfillment.packages p left join fulfillment.orders o on o.id = p.order_id left join fulfillment.products s on s.sku = p.sku where p.code = $1`;

export function flows({ appport, versionOf, connections, services, patienceSeconds = PATIENCE_SECONDS }) {
  const { workflow, database } = connections;
  const step = piece(versionOf);
  const sql = (name, displayName, query, ...args) => step(name, displayName, POSTGRES, "run-query", { auth: database, query, args });
  const use = (name, displayName, capability, input, { key, ...options } = {}) =>
    step(name, displayName, appport, "invoke_capability", { auth: workflow, capability, input, onFailure: "continue", ...(key ? { idempotencyKey: key } : {}) }, options);
  // Light and display tell people something. A package does not wait for a lamp, so what comes of it stops nothing.
  const light = (name, state) => use(name, `Light: ${state}`, "station1.light.signal@1", { state });
  const show = (name, line1, line2) => use(name, "Display", "station1.display.show@1", { line1, line2 });
  const post = (name, displayName, url, data, timeout) => step(name, displayName, HTTP, "send_request", {
    method: "POST", url, headers: {}, queryParams: {}, authType: "BEARER_TOKEN", authFields: { token: services.secret }, body_type: "json", body: { data },
    response_is_binary: false, use_proxy: false, proxy_settings: {}, timeout, followRedirects: false, failureMode: "continue_all",
  });
  const on = (displayName, triggerName, events, ...steps) => trigger(versionOf, { displayName, pieceName: appport, triggerName, input: { auth: workflow, events } }, ...steps);
  const tool = (toolName, toolDescription, inputSchema, ...steps) => trigger(versionOf, { displayName: "MCP Tool", pieceName: MCP, triggerName: "mcp_tool", input: { toolName, toolDescription, inputSchema, returnsResponse: true } }, ...steps);
  const reply = (value) => step("reply", "Reply to MCP client", MCP, "reply_to_mcp_client", { mode: "advanced", response: { response: value }, respond: "stop" });
  const PACKAGE = { name: "package", type: "Text", required: true, description: "The code on the package's label, for example PKG-1001" };
  const LANE = { name: "lane", type: "Text", required: true, description: "ship: to the carrier. inspect: to the inspection bench" };

  const route = {
    displayName: "Route a package",
    trigger: trigger(versionOf, {
      displayName: "Asked to route a package", pieceName: SUBFLOWS, triggerName: "callableFlow",
      input: { mode: "advanced", exampleData: { sampleData: { id: "evt-1", package: "PKG-1001", lane: "ship", wantsPerson: false, by: "assistant", reason: "", dryRun: false } } },
    },
      sql("record", "Look up its order", RECORD, "{{trigger['data']['package']}}", "{{trigger['data']['id']}}"),
      code("policy", "Policy", policy, { record: "{{record}}", lane: "{{trigger['data']['lane']}}", wantsPerson: "{{trigger['data']['wantsPerson']}}" }),
      step("answer", "Answer who asked", SUBFLOWS, "returnResponse", { mode: "advanced", response: { response: { package: "{{trigger['data']['package']}}", verdict: "{{policy['verdict']}}", lane: "{{policy['lane']}}", reasons: "{{policy['reasons']}}", nextAuthorized: "{{policy['nextAuthorized']}}" } } }),
      router("act", "What the policy says",
        ["Only asked", ["{{trigger['data']['dryRun']}}", "true"]],
        ["Not here", ["{{policy['verdict']}}", "decline"], decided("declined", "Record that nothing was done", { journal: "declined" })],
        ["Refused", ["{{policy['verdict']}}", "refuse"], decided("refused", "Record the refusal and hold it", { journal: "refused", status: "held" }), light("hold_light", "hold"), show("hold_text", "{{trigger['data']['package']}}", "ON HOLD")],
        ["Needs a person", ["{{policy['verdict']}}", "approval"],
          step("links", "Make an approval link", APPROVAL, "create_approval_links", {}),
          decided("asked", "Record who must decide", { journal: "approval requested", status: "waiting_for_approval", link: "{{links['approvalLink']}}" }),
          light("person_light", "hold"), show("person_text", "{{trigger['data']['package']}}", "NEEDS APPROVAL"),
          step("approval", "Wait for a person", APPROVAL, "wait_for_approval", {}),
          sql("answered", "Record the answer", `with d as (update fulfillment.decisions set approved = $2::boolean where id = $1 returning package, $2::boolean as yes),
p as (update fulfillment.packages set status = 'routing', status_reason = case when d.yes then 'A person approved it' else 'A person did not approve it' end, updated_at = now() from d where code = d.package)
insert into fulfillment.journal (package, kind, summary) select package, 'approval', case when yes then 'A person approved shipping it' else 'A person did not approve it, so it goes to inspection' end from d returning summary`, "{{trigger['data']['id']}}", "{{approval['approved']}}")],
        ["Allowed", null, decided("allowed", "Record the decision", { journal: "allowed", status: "routing" })]),
      code("go", "Which way", settle, { dryRun: "{{trigger['data']['dryRun']}}", policy: "{{policy}}", approval: "{{approval}}" }),
      router("move", "Move it?",
        ["Move it", ["{{go['move']}}", "yes"],
          use("gate", "Open the gate", "station1.gate.route@1", { package: "{{trigger['data']['package']}}", lane: "{{go['lane']}}", openSeconds: 4 }, { key: "{{trigger['data']['id']}}-gate" }),
          sql("moved", "Record what the gate did", `with d as (update fulfillment.decisions set lane = $2, outcome = $3, appport_request = $4 where id = $1 returning package),
p as (update fulfillment.packages set status = 'needs_attention', status_reason = $5, updated_at = now() from d where code = d.package and status = 'routing' and $3 <> 'succeeded')
insert into fulfillment.journal (package, kind, summary, detail) select package, 'gate', case $3 when 'succeeded' then 'The gate opened to ' || $2 when 'unknown' then 'It is not known whether the gate opened. It is not asked again' else 'The gate did not open: ' || $5 end, jsonb_build_object('outcome', $3, 'request', $4) from d returning kind`,
            "{{trigger['data']['id']}}", "{{go['lane']}}", "{{gate['outcome']}}", "{{gate['requestId']}}", "{{gate['error']['message']}}"),
          router("check", "Did it?", ["It did", ["{{gate['outcome']}}", "succeeded"]], ["It did not", null, light("fault_light", "fault")])],
        ["Leave it", null])),
  };

  /** One row in `decisions`, the package's new status, and a line in the journal: in one statement, so never one without the others. */
  function decided(name, displayName, { journal, status, link = "" }) {
    return sql(name, displayName, `with d as (insert into fulfillment.decisions (id, package, requested_by, proposal, verdict, lane, reasons, approval_link)
  values ($1, $2, $3, jsonb_build_object('lane', $4::text, 'asksForPerson', coalesce($9::text, '') = 'true', 'reason', $5::text), $6, $4, jsonb_build_array($7::text), nullif($8, '')) on conflict (id) do nothing returning package, reasons),
p as (update fulfillment.packages set ${status ? `status = '${status}', status_reason = d.reasons ->> 0,` : ""} updated_at = now() from d where code = d.package)
insert into fulfillment.journal (package, kind, summary, detail) select package, '${journal}', $3 || case when coalesce($9::text, '') = 'true' then ' asked for a person' else ' proposed ' || $4 end || '. ' || (reasons ->> 0), jsonb_build_object('reason', $5::text) from d returning package`,
      "{{trigger['data']['id']}}", "{{trigger['data']['package']}}", "{{trigger['data']['by']}}", "{{trigger['data']['lane']}}", "{{trigger['data']['reason']}}", "{{policy['verdict']}}", "{{policy['reasons'][0]}}", link, "{{trigger['data']['wantsPerson']}}");
  }

  const call = (routeId, name, displayName, payload, waitForResponse) => step(name, displayName, SUBFLOWS, "callFlow", { flowId: routeId, mode: "advanced", flowProps: { payload }, waitForResponse });

  const others = (routeId) => [
    {
      displayName: "Package arrives", webhook: ["station1.package.arrived"],
      trigger: on("A package arrives", "event_delivered", ["station1.package.arrived"],
        sql("arrived", "Record the arrival", `with j as (insert into fulfillment.journal (package, kind, summary, event_id, detail) values (coalesce(nullif($1, ''), 'UNREAD'), 'arrived', 'Detected on the intake pad', $2, $3::jsonb) on conflict (event_id) do nothing returning package),
p as (insert into fulfillment.packages (code, status) select package, 'at_intake' from j on conflict (code) do update set status = 'at_intake', status_reason = '', updated_at = now() returning code)
select p.code, k.quantity, k.label_says, o.id as order_id, o.customer, o.status as order_status, o.value_usd, o.ship_to, o.note, s.name as product, s.on_hand
from p left join fulfillment.packages k on k.code = p.code left join fulfillment.orders o on o.id = k.order_id left join fulfillment.products s on s.sku = k.sku`,
          "{{trigger['payload']['data']['package']}}", "{{trigger['eventId']}}", "{{trigger['payload']}}"),
        router("new", "Seen before?",
          ["New", ["{{arrived[0]['code'] ? 'yes' : 'no'}}", "yes"],
            light("working", "working"), show("working_text", "{{arrived[0]['code']}}", "CHECKING"),
            // It is not waited for here. Its tools are flows of this same Activepieces: with one worker, a flow that held it
            // while the assistant looks around would wait for itself. The proposal comes to a flow of its own.
            post("assistant", "Ask the assistant", `${services.assistant}/decide`, { id: "{{trigger['eventId']}}", package: "{{arrived[0]['code']}}", record: "{{arrived[0]}}" }, 15),
            router("asked", "Is it on it?",
              ["Yes", ["{{assistant['status']}}", "202"], step("patience", "Give it time", DELAY, "delayFor", { unit: "seconds", delayFor: patienceSeconds })],
              ["No", null]),
            sql("open", "Still undecided?", "select case when exists (select from fulfillment.decisions where id = $1) then 'no' else 'yes' end as open", "{{trigger['eventId']}}"),
            router("late", "Decide without it?",
              ["Undecided", ["{{open[0]['open']}}", "yes"],
                code("rule", "Go by the rule", rule, { record: "{{arrived}}", asked: "{{assistant['status'] === 202}}" }),
                call(routeId, "route", "Route the package", { id: "{{trigger['eventId']}}", package: "{{arrived[0]['code']}}", lane: "{{rule['lane']}}", wantsPerson: "{{rule['wantsPerson']}}", by: "rule", reason: "{{rule['reason']}}", dryRun: false }, false)],
              ["Decided", null])],
          ["Repeated", null])),
    },
    {
      displayName: "Assistant proposes", proposals: true,
      trigger: trigger(versionOf, { displayName: "A proposal comes", pieceName: WEBHOOK, triggerName: "catch_webhook", input: { authType: "header", authFields: { headerName: "authorization", headerValue: `Bearer ${services.secret}` } } },
        code("proposal", "Read it", proposal, { said: "{{trigger['body']}}" }),
        call(routeId, "route", "Route the package", { id: "{{trigger['body']['id']}}", package: "{{trigger['body']['package']}}", lane: "{{proposal['lane']}}", wantsPerson: "{{proposal['wantsPerson']}}", by: "{{proposal['by']}}", reason: "{{proposal['reason']}}", dryRun: false }, false)),
    },
    {
      displayName: "Package reaches its lane", webhook: ["station1.package.confirmed"],
      trigger: on("A package reaches a lane", "event_delivered", ["station1.package.confirmed"],
        sql("complete", "Complete the order", `with e as (insert into fulfillment.journal (package, kind, summary, event_id, detail) values ($1, 'confirmed', 'The sensor in the ' || $2 || ' lane saw it', $3, $4::jsonb) on conflict (event_id) do nothing returning package),
p as (update fulfillment.packages set updated_at = now(), status_reason = 'The sensor in the ' || $2 || ' lane saw it',
  status = case when $2 <> coalesce((select case when d.approved = false then 'inspect' else d.lane end from fulfillment.decisions d where d.package = $1 and d.verdict in ('allow', 'approval') order by d.created_at desc limit 1), '') then 'needs_attention' when $2 = 'ship' then 'shipped' else 'in_inspection' end
  from e where code = e.package returning code, status, order_id, sku, quantity),
o as (update fulfillment.orders set status = 'shipped' from p where orders.id = p.order_id and p.status = 'shipped' returning orders.id),
s as (update fulfillment.products set on_hand = on_hand - p.quantity from p where products.sku = p.sku and p.status = 'shipped' returning products.on_hand)
select p.code, p.status, (select id from o) as order_shipped, (select on_hand from s) as left_in_stock from p`,
          "{{trigger['payload']['data']['package']}}", "{{trigger['payload']['data']['lane']}}", "{{trigger['eventId']}}", "{{trigger['payload']}}"),
        router("news", "Anything new?",
          ["Yes", ["{{complete[0]['code'] ? 'yes' : 'no'}}", "yes"],
            light("ready", "ready"), show("ready_text", "{{complete[0]['code']}}", "{{complete[0]['status'] === 'shipped' ? 'SHIPPED' : 'TO INSPECTION'}}"),
            post("notify", "Notify the team", `${services.board}/notifications`, { package: "{{complete[0]['code']}}", text: "{{complete[0]['code']}}: {{complete[0]['status']}}. {{complete[0]['order_shipped'] ? 'Order ' + complete[0]['order_shipped'] + ' is shipped, ' + complete[0]['left_in_stock'] + ' left in stock.' : ''}}" }, 10)],
          ["No", null])),
    },
    {
      displayName: "Watch the station",
      trigger: on("The station changes", "new_event", ["physical.availability.changed", "station1.override.changed"],
        sql("noted", "Write it down", `insert into fulfillment.journal (kind, summary, event_id, detail) values ('station', $1, $2, $3::jsonb) on conflict (event_id) do nothing returning summary`,
          "{{trigger['event'] === 'station1.override.changed' ? (trigger['payload']['data']['active'] ? 'Manual override is on' : 'Manual override is off') : 'Station 1 is ' + trigger['payload']['data']['to']}}", "{{trigger['eventId']}}", "{{trigger['payload']}}")),
    },
    {
      displayName: "MCP: packages waiting",
      trigger: tool("packages_waiting", "Lists the packages that are not finished: at the intake station, held, waiting for a person's approval, being routed, in inspection, or needing attention. Each has its status, why, and its order.", [],
        sql("found", "Find them", `select p.code as package, p.status, p.status_reason as why, p.order_id, o.customer, o.value_usd, p.updated_at from fulfillment.packages p left join fulfillment.orders o on o.id = p.order_id where p.status not in ('expected', 'shipped') order by p.updated_at desc`),
        reply({ packages: "{{found}}" })),
    },
    {
      displayName: "MCP: package history",
      trigger: tool("package_history", "Tells what happened to one package, in order: when it arrived, what was proposed and by whom, what the policy decided and why, who approved it, where the gate sent it and whether the sensor saw it. Leave the package empty for the one that last changed.", [{ ...PACKAGE, required: false }],
        sql("history", "Read the journal", `with w as (select coalesce(nullif($1, ''), (select code from fulfillment.packages where status <> 'expected' order by updated_at desc limit 1)) as code)
select w.code as package, p.status, o.id as order_id, o.status as order_status, o.note as order_note, p.label_says, o.ship_to, (select json_agg(json_build_object('at', j.at, 'what', j.kind, 'summary', j.summary) order by j.id) from fulfillment.journal j where j.package = w.code) as events
from w left join fulfillment.packages p on p.code = w.code left join fulfillment.orders o on o.id = p.order_id`, "{{trigger['package']}}"),
        reply("{{history[0]}}")),
    },
    {
      displayName: "MCP: next authorized operation",
      trigger: tool("next_authorized_operation", "Asks the floor's policy what may be done with a package now, without doing it: allow, approval (a person must agree), refuse or decline, with the reasons.", [PACKAGE, { ...LANE, required: false, description: `${LANE.description}. Default: ship` }],
        call(routeId, "asked", "Ask the policy", { id: "dry", package: "{{trigger['package']}}", lane: "{{trigger['lane'] || 'ship'}}", wantsPerson: false, by: "MCP client", reason: "", dryRun: true }, true),
        reply("{{asked['data']}}")),
    },
    {
      displayName: "MCP: request routing",
      trigger: tool("request_routing", "Asks for the package on the intake pad to be sent to a lane. The floor's policy decides, as it does for every package: it may be allowed, refused with the reason, or wait for a person's approval. Not repeated safely: check package_history before asking again.", [PACKAGE, LANE, { name: "reason", type: "Text", required: true, description: "Why. It is kept with the decision" }],
        code("request", "Name this request", newRequest, {}),
        call(routeId, "asked", "Ask for it", { id: "{{request['id']}}", package: "{{trigger['package']}}", lane: "{{trigger['lane']}}", wantsPerson: false, by: "MCP client", reason: "{{trigger['reason']}}", dryRun: false }, true),
        reply("{{asked['data']}}")),
    },
  ];
  return { route, others };
}
