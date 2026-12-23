import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Request, Response } from 'express';

import { Gateway } from '../../entities/gateway.entity';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { Conversation } from '../../entities/conversation.entity';
import { Message } from '../../entities/message.entity';

import { AgentRuntimeService } from '../agents/agent-runtime.service';
import { A2AAgentCardService } from './a2a-agent-card.service';
import { agentRunToTask, type TaskViewOptions } from './a2a-task.mapper';
import { A2AMessageHandler } from './a2a-message.handler';
import { A2ATaskHandler } from './a2a-task.handler';
import { findGatewayRun } from '../gateways/gateway-servable';
import { MetricsRecorderService } from '../../common/metrics/metrics-recorder.service';
import type { ChannelPolicy } from '../gateways/channel-policy.service';
import { MetricType } from '../../entities/usage-metric.entity';
import type {
  JsonRpcRequest,
  JsonRpcResponse,
  Task,
  StreamResponse,
} from './types/a2a-spec.types';
import { A2A_ERROR_CODES } from './types/a2a-spec.types';

/** Default poll timeout for message/send (ms). */
const SEND_POLL_TIMEOUT_MS = 30_000;
const SEND_POLL_INTERVAL_MS = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The JSON-RPC methods that start or continue a task, and so spend: the
 * v0.2.x names and the v1.0 ones. Reads, cancels and resubscribes do not.
 */
export const A2A_RUN_METHODS: ReadonlySet<string> = new Set([
  'message/send',
  'SendMessage',
  'message/stream',
  'StreamMessage',
  'SendStreamingMessage',
]);

@Injectable()
export class A2AServerService {
  private readonly logger = new Logger(A2AServerService.name);
  private readonly messageHandler: A2AMessageHandler;
  private readonly taskHandler: A2ATaskHandler;

  constructor(
    private readonly agentRuntimeService: AgentRuntimeService,
    private readonly agentCardService: A2AAgentCardService,
    @InjectRepository(AgentRun)
    private readonly runRepository: Repository<AgentRun>,
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @Optional() private readonly metrics?: MetricsRecorderService,
  ) {
    const helpers = {
      pollForCompletion: this.pollForCompletion.bind(this),
      getRunMessages: this.getRunMessages.bind(this),
      findActiveRunByConversationId: this.findActiveRunByConversationId.bind(this),
      writeStreamResponse: this.writeStreamResponse.bind(this),
      jsonRpcError: this.jsonRpcError.bind(this),
    };

    this.messageHandler = new A2AMessageHandler(
      agentRuntimeService,
      runRepository,
      messageRepository,
      helpers,
      this.metrics,
    );

    this.taskHandler = new A2ATaskHandler(
      agentRuntimeService,
      runRepository,
      messageRepository,
      { getRunMessages: helpers.getRunMessages },
    );
  }

  // --- Main JSON-RPC dispatcher ---

  async handleJsonRpc(
    gateway: Gateway,
    req: Request,
    body: any,
    res: Response,
    context?: {
      agent?: any;
      org?: any;
      baseUrl?: string;
      /**
       * The channel this A2A gateway is: the options a task's run starts
       * with (per-run cost cap, app stamp, visitor memory rule). Resolved
       * by the caller, which has already applied the caller's own rate
       * limit and the app's spend cap.
       */
      policy?: ChannelPolicy | null;
    },
  ): Promise<void> {
    // Malformed / empty body
    if (!body || typeof body !== 'object') {
      res.json(this.jsonRpcError(null, A2A_ERROR_CODES.PARSE_ERROR, 'Parse error: invalid JSON'));
      return;
    }

    // Missing or wrong jsonrpc version
    if (body.jsonrpc !== '2.0') {
      res.json(this.jsonRpcError(body.id ?? null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"'));
      return;
    }

    // Missing method
    if (!body.method || typeof body.method !== 'string') {
      res.json(this.jsonRpcError(body.id ?? null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: method is required'));
      return;
    }

    // Missing or invalid id (notifications not supported, id must be string or number)
    if (body.id == null) {
      res.json(this.jsonRpcError(null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: id is required'));
      return;
    }
    if (typeof body.id !== 'string' && typeof body.id !== 'number') {
      res.json(this.jsonRpcError(null, A2A_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: id must be a string or number'));
      return;
    }

    // Invalid params type
    if (body.params !== undefined && typeof body.params !== 'object') {
      res.json(this.jsonRpcError(body.id, A2A_ERROR_CODES.INVALID_PARAMS, 'Invalid params: must be an object'));
      return;
    }

    const rpcReq = body as JsonRpcRequest;
    // Who approves on the provider's side, named to the caller while a task
    // waits for that approval.
    const view: TaskViewOptions = { providerName: context?.org?.name ?? null };

    try {
      // Normalize method names: support both v0.2.x (message/send) and v1.0 (SendMessage)
      const method = rpcReq.method;

      switch (method) {
        case 'message/send':
        case 'SendMessage': {
          this.metrics?.record(MetricType.A2A_MESSAGE, {
            organizationId: gateway.organizationId,
            dimensions: { agentId: gateway.agentId },
          });
          const task = await this.messageHandler.handleMessageSend(gateway, rpcReq.params, rpcReq.id, context?.policy, view);
          // v1.0 (PascalCase) wraps in { task }, v0.2.x returns task directly
          const result = method === 'SendMessage' ? { task } : task;
          res.json(this.jsonRpcSuccess(rpcReq.id, result));
          return;
        }

        case 'message/stream':
        case 'StreamMessage':
        case 'SendStreamingMessage': {
          this.metrics?.record(MetricType.A2A_MESSAGE, {
            organizationId: gateway.organizationId,
            dimensions: { agentId: gateway.agentId },
          });
          await this.messageHandler.handleMessageStream(gateway, rpcReq.params, rpcReq.id, req, res, context?.policy, view);
          return;
        }

        // Reattach an SSE stream to a task that is still running, for a client
        // whose original stream dropped. `SubscribeToTask` is the v1.0 name;
        // `tasks/resubscribe` is what v0.2.x / v0.3.x clients send.
        case 'SubscribeToTask':
        case 'tasks/resubscribe': {
          await this.messageHandler.handleTaskSubscribe(gateway, rpcReq.params, rpcReq.id, req, res, view);
          return;
        }

        case 'tasks/get':
        case 'GetTask': {
          const task = await this.taskHandler.handleTasksGet(gateway, rpcReq.params, rpcReq.id, view);
          res.json(this.jsonRpcSuccess(rpcReq.id, task));
          return;
        }

        case 'tasks/cancel':
        case 'CancelTask': {
          const task = await this.taskHandler.handleTasksCancel(gateway, rpcReq.params, rpcReq.id, view);
          res.json(this.jsonRpcSuccess(rpcReq.id, task));
          return;
        }

        case 'tasks/list':
        case 'ListTasks': {
          const result = await this.taskHandler.handleTasksList(gateway, rpcReq.params, rpcReq.id, view);
          res.json(this.jsonRpcSuccess(rpcReq.id, result));
          return;
        }

        case 'GetExtendedAgentCard':
        case 'agent/getAuthenticatedExtendedCard': {
          // Return the full agent card with security schemes (authenticated access)
          if (context?.agent && context?.org && context?.baseUrl) {
            const card = this.agentCardService.buildAgentCard(
              gateway, context.agent, context.org, context.baseUrl,
            );
            res.json(this.jsonRpcSuccess(rpcReq.id, card));
          } else {
            res.json(
              this.jsonRpcError(rpcReq.id, A2A_ERROR_CODES.INTERNAL_ERROR,
                'Unable to build extended agent card'),
            );
          }
          return;
        }

        // Push notification methods -- not supported, return proper A2A error
        // Covers both v0.2.x (tasks/pushNotification/...) and v1.0 (PascalCase)
        // and TCK variant (tasks/pushNotificationConfig/...)
        case 'tasks/pushNotification/set':
        case 'tasks/pushNotification/get':
        case 'tasks/pushNotification/list':
        case 'tasks/pushNotification/delete':
        case 'tasks/pushNotificationConfig/set':
        case 'tasks/pushNotificationConfig/get':
        case 'tasks/pushNotificationConfig/list':
        case 'tasks/pushNotificationConfig/delete':
        case 'SetTaskPushNotificationConfig':
        case 'CreateTaskPushNotificationConfig':
        case 'GetTaskPushNotificationConfig':
        case 'ListTaskPushNotificationConfigs':
        case 'DeleteTaskPushNotificationConfig':
          res.json(
            this.jsonRpcError(rpcReq.id, A2A_ERROR_CODES.PUSH_NOTIFICATIONS_NOT_SUPPORTED,
              'Push notifications are not supported. Use message/stream for real-time updates.'),
          );
          return;

        default:
          res.json(
            this.jsonRpcError(rpcReq.id, A2A_ERROR_CODES.METHOD_NOT_FOUND, `Unknown method: ${rpcReq.method}`),
          );
          return;
      }
    } catch (error: any) {
      const errorCode = error.code && typeof error.code === 'number'
        ? error.code
        : A2A_ERROR_CODES.INTERNAL_ERROR;
      this.logger.error(`A2A JSON-RPC error [${rpcReq.method}] (${errorCode}): ${error.message}`, error.stack);
      res.json(
        this.jsonRpcError(rpcReq.id, errorCode, error.message),
      );
    }
  }

  // --- Helpers (shared across handlers) ---

  /**
   * Poll the run until it reaches a terminal state or timeout.
   */
  private async pollForCompletion(
    runId: string,
    organizationId: string,
    view: TaskViewOptions = {},
  ): Promise<Task> {
    const maxAttempts = Math.ceil(SEND_POLL_TIMEOUT_MS / SEND_POLL_INTERVAL_MS);

    for (let i = 0; i < maxAttempts; i++) {
      const run = await this.runRepository.findOne({
        where: { id: runId, organizationId },
      });
      if (!run) {
        throw Object.assign(new Error('Task not found'), {
          code: A2A_ERROR_CODES.TASK_NOT_FOUND,
        });
      }

      if (run.isDone() || run.status === AgentRunStatus.WAITING_INPUT) {
        const messages = await this.getRunMessages(run);
        return agentRunToTask(run, messages, view);
      }

      await this.sleep(SEND_POLL_INTERVAL_MS);
    }

    // Timeout: return current state without waiting further
    const run = await this.runRepository.findOne({
      where: { id: runId, organizationId },
    });
    const messages = run ? await this.getRunMessages(run) : [];
    return agentRunToTask(run, messages, view);
  }

  /**
   * The latest run of `gateway`'s own agent in this context, or null: by
   * our conversation id, else by the context id the caller chose itself
   * (`metadata.a2aContextId`, stamped on every run started in it). An
   * official A2A client makes up its own context id, so without the second
   * lookup its follow-up messages never found the run waiting for them.
   */
  private async findActiveRunByConversationId(
    conversationId: string,
    gateway: Gateway,
  ): Promise<AgentRun | null> {
    // conversationId is a uuid column: any other id can only be the caller's own.
    const byConversation = UUID_RE.test(conversationId)
      ? await findGatewayRun(this.runRepository, gateway, { conversationId })
      : null;
    if (byConversation || !gateway?.agentId || !gateway.organizationId) return byConversation;
    if (typeof (this.runRepository as any).createQueryBuilder !== 'function') return null;
    return this.runRepository
      .createQueryBuilder('run')
      .where('run.organizationId = :orgId', { orgId: gateway.organizationId })
      .andWhere('run.agentId = :agentId', { agentId: gateway.agentId })
      .andWhere("run.metadata->>'a2aContextId' = :extCtx", { extCtx: conversationId })
      .orderBy('run.createdAt', 'DESC')
      .getOne();
  }

  private async getRunMessages(run: AgentRun): Promise<Message[]> {
    if (!run.conversationId) return [];
    return this.messageRepository.find({
      where: { conversationId: run.conversationId },
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Write one SSE frame of a streaming A2A method.
   *
   * Per the JSON-RPC binding, each frame's `data` is a COMPLETE JSON-RPC
   * response envelope carrying a StreamResponse in `result`, reusing the id of
   * the request that opened the stream:
   *
   *   data: {"jsonrpc":"2.0","id":1,"result":{"statusUpdate":{...}}}
   *
   * A conforming client validates every frame against that envelope and
   * raises on the first one that is a bare event object instead.
   */
  private writeStreamResponse(
    res: Response,
    rpcId: string | number,
    payload: StreamResponse,
  ): void {
    const envelope = this.jsonRpcSuccess(rpcId, payload);
    res.write(`data: ${JSON.stringify(envelope)}\n\n`);
  }

  private jsonRpcSuccess(id: string | number, result: any): JsonRpcResponse {
    return { jsonrpc: '2.0', result, id };
  }

  private jsonRpcError(
    id: string | number | null,
    code: number,
    message: string,
    data?: any,
  ): JsonRpcResponse {
    return { jsonrpc: '2.0', error: { code, message, data }, id };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
