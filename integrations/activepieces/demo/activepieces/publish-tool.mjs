/**
 * Publishes one AppPort capability as an MCP tool of its own, through Activepieces' own mechanism: a flow that starts with
 * the "MCP Tool" trigger, uses the capability, and replies. The tool gets the capability's real name, its description and
 * a parameter for each of its fields, read from the same form the editor shows.
 *
 * It publishes what it is told to and nothing else. It gives no permission: a call runs as the connection it was given,
 * and the application decides.
 */
import { piece, trigger } from "./steps.mjs";

const APPPORT = "@activepieces/piece-appport";
const MCP = "@activepieces/piece-mcp";
const TYPES = { NUMBER: "Number", CHECKBOX: "Boolean", DATE_TIME: "Date" };

export async function publishCapability(ap, { capability, connection, notice = "" }) {
  const auth = `{{connections['${connection}']}}`;
  const ask = (stepName, propertyName, input) => ap.options({ pieceName: APPPORT, stepName, propertyName, input: { auth, ...input } });
  const readOnly = (await ask("read_capability", "capability", {})).options.some((option) => option.value === capability);
  const actionName = readOnly ? "read_capability" : "invoke_capability";
  const { "/about": about, ...fields } = await ask(actionName, "input", { capability });
  if (!about) throw new Error(`${connection} publishes no ${capability}`);

  // An MCP parameter is text, a number, yes/no or a date. What a form shows as a choice, a list or an object says so in words.
  const parameters = Object.entries(fields).map(([key, field]) => {
    const choices = field.options?.options?.map((option) => option.label);
    const structured = ["JSON", "OBJECT", "ARRAY"].includes(field.type);
    return { key, name: key.replaceAll("/", "_"), type: TYPES[field.type] ?? "Text", required: field.required, description: [field.description || field.displayName, choices && `One of: ${choices.join(", ")}`, structured && "As JSON text"].filter(Boolean).join(". ") };
  });
  const [name] = capability.split("@");
  const step = piece(ap.versionOf);
  const flow = trigger(ap.versionOf,
    {
      displayName: "MCP Tool", pieceName: MCP, triggerName: "mcp_tool",
      input: { toolName: name.replaceAll(".", "_"), toolDescription: [about.description.replaceAll("**", "").split("\n\n").map((part) => (/[.!?]$/.test(part) ? part : `${part}.`)).join(" "), notice].filter(Boolean).join(" "), inputSchema: parameters.map(({ key: _, ...parameter }) => parameter), returnsResponse: true },
    },
    step("use", name, APPPORT, actionName, { auth, capability, input: Object.fromEntries(parameters.map((p) => [p.key, `{{trigger['${p.name}']}}`])), ...(readOnly ? {} : { onFailure: "continue" }) },
      { schemas: { input: { type: "MANUAL", schema: { "/about": about, ...fields } } } }),
    step("reply", "Reply to MCP client", MCP, "reply_to_mcp_client", { mode: "advanced", response: { response: "{{use}}" }, respond: "stop" }));
  return ap.publish({ displayName: `MCP: ${name}`, trigger: flow });
}
