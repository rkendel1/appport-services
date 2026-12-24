/** The provider in AppPort's own pipeline, hosted as an application would host it. */
import { createApplication, instantiateProvider, MemoryExternalCallRecorder, MemoryIdempotencyStore, verifyExternalCall, type EventLog } from "@appport/core";
import { permissionAuthorizer } from "@appport/authorization";
import { createRequest, newRequestId } from "@appport/protocol";
import { imessage as text, imessageAttachmentEvents, imessageEvents, imessagePresenceEvents, imessageProvider, type AttachmentConfiguration, type ImessageOptions } from "../../src/index.js";

export const ALL = ["imessage.read", "imessage.recipients.resolve", "imessage.send", "imessage.consume", "imessage.receive", "imessage.conversations.read", "imessage.participants.read", "imessage.groups.create", "imessage.groups.modify", "imessage.messages.react", "imessage.messages.reply", "imessage.messages.edit", "imessage.messages.unsend", "imessage.messages.delivery", "imessage.messages.read.receipts", "imessage.messages.read.mark", "imessage.presence.typing", "imessage.presence.typing.send"];

export class Refused extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, any>) { super(`${code}: ${message}`); }
}
export interface CallOptions { key?: string; permissions?: readonly string[]; id?: string; tenant?: string; signal?: AbortSignal; timeoutMs?: number }

export async function host(accounts: AttachmentConfiguration["accounts"], options?: Partial<ImessageOptions> & { limits?: AttachmentConfiguration["attachments"]; typingSeconds?: number; eventLog?: EventLog }) {
  const imessage = options?.storage ? imessageProvider(options as ImessageOptions) : text;
  const log: string[] = [];
  const write = (level: string) => (message: string) => void log.push(`${level} ${message}`);
  const checked = imessage.configuration!.validate({ accounts, ...(options?.limits ? { attachments: options.limits } : {}), ...(options?.typingSeconds ? { typingSeconds: options.typingSeconds } : {}) });
  if (!checked.ok) throw new Error(JSON.stringify(checked.issues));
  const instance = await imessage.start({ name: "imessage", config: checked.value, credential: async () => null, log: { info: write("info"), warn: write("warn"), error: write("error") }, signal: new AbortController().signal });
  const recorder = new MemoryExternalCallRecorder();
  const application = createApplication({
    application: { id: "test.imessage", name: "Test", version: "1.0.0" },
    capabilities: instantiateProvider(imessage, instance, { name: "imessage", recorder }), events: [...imessageEvents, ...imessagePresenceEvents, ...(options?.storage ? imessageAttachmentEvents : [])], ...(options?.eventLog ? { eventLog: options.eventLog } : {}),
    authorizer: permissionAuthorizer(), idempotency: new MemoryIdempotencyStore()
  });
  async function call<T = any>(name: string, input: unknown = {}, o: CallOptions = {}): Promise<T> {
    const response: any = await application.handleRequest(
      { ...createRequest({ requestId: newRequestId(), capability: { name, version: 1 }, input: input as never }), ...(o.key ? { idempotencyKey: o.key } : {}), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) },
      { ...(o.signal ? { signal: o.signal } : {}), session: { id: "s", applicationId: "test.imessage", createdAt: new Date().toISOString(), principal: { id: o.id ?? "ada", type: "user", attributes: o.tenant ? { tenantId: o.tenant } : {} }, permissions: o.permissions ?? ALL } } as never
    );
    if (!response.ok) throw new Refused(response.error.code, response.error.message, response.error.details ?? {});
    return response.output;
  }
  const records = () => [...recorder.calls.values()];
  return { instance, application, log, call, records, verify: () => verifyExternalCall(imessage, instance, records().at(-1)!), close: () => instance.close!() as Promise<void> };
}

export async function until<T>(what: string, check: () => T | Promise<T>, timeoutMs = 8000): Promise<Exclude<NonNullable<T>, false>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<NonNullable<T>, false>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
