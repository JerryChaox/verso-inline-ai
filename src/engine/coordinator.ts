import { VersoStore } from "../state/store";
import { CommentThread, TaskTarget } from "../types";
import { BuiltinAgentRunner } from "./builtinRunner";
import { VersoMcpServer } from "./mcpServer";

/**
 * Coordinates per-target serial execution queues so rapid-fire `@` directives on the same
 * note or canvas never race or blind-overwrite each other, and routes cleanly between
 * Built-in API Runner and External MCP Agent modes.
 */
export class VersoTaskCoordinator {
  private targetQueues = new Map<string, Promise<void>>();

  constructor(
    private store: VersoStore,
    private builtinRunner: BuiltinAgentRunner,
    private mcpServer: VersoMcpServer,
  ) {}

  async submitNewTask(target: TaskTarget, instruction: string): Promise<CommentThread> {
    if (target.anchorText) {
      this.store.supersedeOpenThreads(target.path, target.anchorText);
    }
    const thread = this.store.createThread(target, instruction);
    this.store.addActivity(
      target.path,
      `Queued: ${instruction.slice(0, 90)}`,
      "queued",
      thread.id,
    );
    void this.scheduleExecution(target.path, thread);
    return thread;
  }

  async submitHumanReply(commentId: string, replyText: string): Promise<CommentThread | null> {
    const thread = this.store.appendHumanReply(commentId, replyText);
    if (!thread) return null;
    this.store.addActivity(
      thread.target.path,
      `Human replied: ${replyText.slice(0, 80)}`,
      "queued",
      thread.id,
    );
    void this.scheduleExecution(thread.target.path, thread);
    return thread;
  }

  private scheduleExecution(targetPath: string, thread: CommentThread): Promise<void> {
    const prev = this.targetQueues.get(targetPath) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const mode = this.store.settings.engineMode;
        if (mode === "verso_cloud" && this.store.settings.preferPiAgentOnCloud) {
          await this.mcpServer.dispatchExternalWakeup(targetPath, thread);
        } else if (mode === "verso_cloud" || mode === "builtin") {
          await this.builtinRunner.runForTarget(targetPath, thread);
        } else {
          await this.mcpServer.dispatchExternalWakeup(targetPath, thread);
        }
      });

    this.targetQueues.set(targetPath, next);
    void next.finally(() => {
      if (this.targetQueues.get(targetPath) === next) {
        this.targetQueues.delete(targetPath);
      }
    });
    return next;
  }
}
