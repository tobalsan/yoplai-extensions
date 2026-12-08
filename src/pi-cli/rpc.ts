import { z } from "zod";
import type { CliInput } from "../local-cli/process.js";
import type { RuntimeImage, RuntimeSteerImage } from "../local-cli/runtime.js";

const response = z.object({
  type: z.literal("response"),
  id: z.string(),
  command: z.string(),
  success: z.boolean(),
  error: z.string().optional(),
  data: z.object({ disposition: z.string().optional() }).optional(),
});
const dialog = z.object({ id: z.string(), method: z.enum(["select", "confirm", "input", "editor"]) });

type SteerResult = "accepted" | "rejected";
type PendingSteer = {
  command: "steer" | "clear_queue";
  resolve(result: SteerResult): void;
};

export class PiRpcTurn {
  promptError?: string;
  private stdin?: CliInput;
  private nextId = 0;
  private ended = false;
  private promptAcknowledged = false;
  private readonly pending = new Map<string, PendingSteer>();

  constructor(private readonly onReady: () => void, private readonly signal: AbortSignal) {}

  start(stdin: CliInput, message: string, images?: RuntimeImage[]) {
    this.stdin = stdin;
    stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message, ...(images?.length ? { images } : {}) }));
  }

  async steer(message: string, images?: RuntimeSteerImage[]): Promise<SteerResult> {
    const stdin = this.stdin;
    if (!stdin || this.ended || this.signal.aborted) return "rejected";
    const id = String(++this.nextId);
    return new Promise((resolve) => {
      this.pending.set(id, { command: "steer", resolve });
      stdin.write(JSON.stringify({ id, type: "steer", message, ...(images?.length ? { images } : {}) }));
    });
  }

  accept(event: unknown) {
    if (!event || typeof event !== "object" || !("type" in event)) return;
    if (event.type === "agent_settled") {
      this.ended = true;
      this.closeWhenSettled();
    } else if (event.type === "extension_ui_request") {
      const { data: request } = dialog.safeParse(event);
      if (request) this.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: request.id, cancelled: true }));
    } else if (event.type === "response") {
      const { data: reply } = response.safeParse(event);
      if (!reply) return;
      if (reply.id === "prompt" && reply.command === "prompt" && !this.promptAcknowledged) {
        this.promptAcknowledged = true;
        if (!reply.success || reply.data?.disposition === "handled") {
          if (!reply.success) this.promptError = reply.error || "Prompt rejected";
          this.ended = true;
          this.closeWhenSettled();
        } else if (!this.ended && !this.signal.aborted) {
          this.onReady();
        }
      } else {
        const pending = this.pending.get(reply.id);
        if (!pending || pending.command !== reply.command) return;
        this.pending.delete(reply.id);
        if (pending.command === "clear_queue" || !reply.success) {
          pending.resolve("rejected");
        } else if (!this.ended || reply.data?.disposition === "handled") {
          pending.resolve("accepted");
        } else {
          // A steer acknowledged after settlement can still be in Pi's idle queue.
          const id = String(++this.nextId);
          this.pending.set(id, { command: "clear_queue", resolve: pending.resolve });
          this.stdin?.write(JSON.stringify({ id, type: "clear_queue" }));
        }
        this.closeWhenSettled();
      }
    }
  }

  private closeWhenSettled() {
    if (!this.ended || this.pending.size !== 0) return;
    this.stdin?.end();
    this.stdin = undefined;
  }

  exited() {
    this.ended = true;
    for (const pending of this.pending.values()) pending.resolve("rejected");
    this.pending.clear();
  }
}
