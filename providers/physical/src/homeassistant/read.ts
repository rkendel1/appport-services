/**
 * Reads what the snapshot needs from a running Home Assistant over one short WebSocket connection, as the same non-admin
 * user the provider will use. Every command here is open to such a user. A refused token ends it at once and is not
 * retried: Home Assistant counts refusals toward banning the address.
 */
import { connectionUrl } from "../config.js";
import type { HomeAssistantData } from "./snapshot.js";

export interface ReadOptions {
  readonly url: string;
  /** An access token of a user who is not an administrator. */
  readonly token: string;
  readonly allowInsecure?: boolean;
  readonly language?: string;
  readonly timeoutMs?: number;
}

/** Things Home Assistant answered with a failure; the message is Home Assistant's, never the token. */
export class HomeAssistantRefused extends Error {
  constructor(message: string) { super(message); this.name = "HomeAssistantRefused"; }
}

export async function readHomeAssistant(options: ReadOptions): Promise<HomeAssistantData> {
  const base = connectionUrl("snapshot", { protocol: "homeassistant", url: options.url, ...(options.allowInsecure ? { allowInsecure: true } : {}) });
  const url = `${base.protocol === "https:" ? "wss:" : "ws:"}//${base.host}${base.pathname.replace(/\/+$/, "")}/api/websocket`;
  const socket = new WebSocket(url);
  const pending = new Map<number, (frame: any) => void>();
  let next = 1;
  let version = "unknown";
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  try {
    await new Promise<void>((resolve, reject) => {
      timeout.addEventListener("abort", () => reject(new Error("Home Assistant did not answer in time")), { once: true });
      socket.addEventListener("error", () => reject(new Error(`could not connect to ${base.origin}`)), { once: true });
      socket.addEventListener("close", () => reject(new Error("Home Assistant closed the connection")), { once: true });
      socket.addEventListener("message", (message) => {
        let frames: any;
        try { frames = JSON.parse(String(message.data)); } catch { return; }
        for (const frame of Array.isArray(frames) ? frames : [frames]) {
          if (frame.type === "auth_required") socket.send(JSON.stringify({ type: "auth", access_token: options.token }));
          else if (frame.type === "auth_invalid") reject(new HomeAssistantRefused("Home Assistant refused this token. Do not retry with it: Home Assistant counts refusals toward banning this address"));
          else if (frame.type === "auth_ok") { version = frame.ha_version ?? version; resolve(); }
          else if (frame.type === "result") { pending.get(frame.id)?.(frame); pending.delete(frame.id); }
        }
      });
    });
    const ask = (message: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
      const id = next++;
      timeout.addEventListener("abort", () => reject(new Error(`no answer to ${String(message.type)}`)), { once: true });
      pending.set(id, (frame) => (frame.success ? resolve(frame.result) : reject(new HomeAssistantRefused(`${String(message.type)}: ${frame.error?.code ?? "error"}: ${String(frame.error?.message ?? "")}`.slice(0, 300)))));
      socket.send(JSON.stringify({ id, ...message }));
    });
    const [labels, entities, devices, areas, floors, services, states, translations] = await Promise.all([
      ask({ type: "config/label_registry/list" }),
      ask({ type: "config/entity_registry/list" }),
      ask({ type: "config/device_registry/list" }),
      ask({ type: "config/area_registry/list" }),
      ask({ type: "config/floor_registry/list" }),
      ask({ type: "get_services" }),
      ask({ type: "get_states" }),
      ask({ type: "frontend/get_translations", language: options.language ?? "en", category: "services" })
    ]);
    return { haVersion: version, labels, entities, devices, areas, floors, services, states, translations: translations?.resources ?? {} };
  } finally {
    socket.close();
  }
}
