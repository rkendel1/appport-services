/** The part of Activepieces' own REST API that the demo uses: what its web app calls when a person clicks. */
export async function activepieces({ url, email, password }) {
  const base = `${url.replace(/\/$/, "")}/api/v1`;
  let token = "";
  async function request(method, path, body) {
    const response = await fetch(base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 600)}`);
    return text ? JSON.parse(text) : null;
  }
  const signedIn = await request("POST", "/authentication/sign-in", { email, password });
  token = signedIn.token;
  const { projectId } = signedIn;
  const pieces = new Map((await request("GET", "/pieces?includeHidden=true")).map((piece) => [piece.name, piece.version]));
  /** The piece from npm, or else a development copy, which has the name Activepieces gives its own. */
  const appport = ["@appport/piece-appport", "@activepieces/piece-appport"].find((name) => pieces.has(name));
  if (!appport) throw new Error("Install @appport/piece-appport in this Activepieces first");
  const versionOf = (name) => pieces.get(name) ?? (() => { throw new Error(`${name} is not installed in this Activepieces`); })();

  return {
    projectId, appport, versionOf, request,
    get: (path) => request("GET", path),
    async connect({ externalId, displayName, pieceName, props }) {
      await request("POST", "/app-connections", { externalId, displayName, pieceName, projectId, type: "CUSTOM_AUTH", value: { type: "CUSTOM_AUTH", props }, pieceVersion: versionOf(pieceName) });
      return `{{connections['${externalId}']}}`;
    },
    /** What a dynamic field offers, given the fields before it: the same call the form in the editor makes. */
    async options({ pieceName, stepName, propertyName, input }) {
      const { options } = await request("POST", "/pieces/options", { projectId, pieceName, pieceVersion: versionOf(pieceName), actionOrTriggerName: stepName, propertyName, input });
      return options;
    },
    /** A flow with this name, exactly as given, published and on. Runs of an earlier one that still wait are cancelled: they are about a floor that is gone. */
    async publish({ displayName, trigger }) {
      const { data } = await request("GET", `/flows?projectId=${projectId}&limit=100&name=${encodeURIComponent(displayName)}`);
      const flow = data.find((f) => f.version.displayName === displayName) ?? (await request("POST", "/flows", { projectId, displayName }));
      await request("POST", "/flow-runs/cancel", { projectId, flowId: [flow.id], status: ["PAUSED", "QUEUED"] });
      const imported = await request("POST", `/flows/${flow.id}`, { type: "IMPORT_FLOW", request: { displayName, trigger, schemaVersion: null, notes: null } });
      if (!imported.version.valid) throw new Error(`"${displayName}" is not valid: ${invalid(imported.version.trigger).join(", ") || "see it in the editor"}`);
      await request("POST", `/flows/${flow.id}`, { type: "LOCK_AND_PUBLISH", request: { status: "ENABLED" } });
      return flow;
    },
    setMcpTools: (disabledTools) => request("POST", `/projects/${projectId}/mcp-server`, { disabledTools }),
    mcpAccess: () => request("POST", `/projects/${projectId}/mcp-server/token`, {}),
  };
}

const invalid = (step) => (step ? [...(step.valid ? [] : [step.name]), ...(step.children ?? []).flatMap(invalid), ...invalid(step.nextAction)] : []);
