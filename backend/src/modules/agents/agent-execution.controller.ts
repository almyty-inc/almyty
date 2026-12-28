import {
  Body,
  Controller,
  HttpException,
  HttpStatus,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Optional,
  Request,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { In, Repository } from 'typeorm';

import { AgentFile } from '../../entities/file.entity';
import { AgentsService } from './agents.service';
import { AgentExecutionEngine, StreamEvent } from './agent-execution.engine';
import { AgentRuntimeService } from './agent-runtime.service';
import { AgentNotActive, agentIsTryable, runsOnAutonomousRuntime } from './agent-invocation';
import { InvokeAgentDto, autonomousInputProblem } from './dto/invoke-agent.dto';
import { inputWithAttachmentLines, invokeAttachments } from './invoke-attachments';
import { callbackUrlOf } from './run-callback.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PrivateAgentGuard } from '../../common/authorization/private-resource.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RbacAction, RBAC_PERMISSIONS } from '../../common/authorization/rbac-actions';
import { userPrincipal } from '../../common/authorization/execution-access.service';

/**
 * Agent invoke / stream endpoints. Split out of the main
 * AgentsController so the controller can stay focused on agent CRUD.
 */
@Controller('agents')
@ApiTags('Agents')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PrivateAgentGuard)
export class AgentExecutionController {
  private readonly logger = new Logger(AgentExecutionController.name);

  constructor(
    private readonly agentsService: AgentsService,
    private readonly executionEngine: AgentExecutionEngine,
    private readonly runtimeService: AgentRuntimeService,
    // @Optional() so the harnesses that build this controller with three
    // arguments keep working; without it an invoke with attachments is refused.
    @Optional() @InjectRepository(AgentFile) private readonly files?: Repository<AgentFile>,
  ) {}

  @Post(':id/invoke')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  @ApiOperation({ summary: 'Invoke/execute an agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiBody({ description: 'Agent invocation input, variables, and metadata' })
  @ApiResponse({ status: 200, description: 'Agent executed successfully' })
  @ApiResponse({ status: 400, description: 'Agent not active or invalid input' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (30 requests per minute)' })
  async invokeAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ValidationPipe) invokeDto: InvokeAgentDto,
    @Request() req: any,
  ) {
    const callbackUrl = callbackUrlOf(invokeDto);
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const userId = req.user.sub || req.user.id;
      const principal = userPrincipal(userId);
      const agent = await this.agentsService.getAgent(id, organizationId);
      // A team agent the caller is not a member for is not found -- before
      // its status, or anything else about it, is answered.
      await this.runtimeService.executionAccess.assertCanExecute(principal, agent, 'Agent');

      // The agent's own page tries a draft before it is turned on; its
      // channels, gateways and schedules still need it active
      // (agent-invocation.ts, agentIsTryable).
      if (!agentIsTryable(agent)) {
        const refusal = new AgentNotActive(String(agent.status));
        throw new HttpException(
          { success: false, message: refusal.message, error: refusal.code },
          HttpStatus.BAD_REQUEST,
        );
      }

      // Autonomous agents have no pipeline graph to execute; routing them
      // through the pipeline engine silently returns an empty "completed"
      // run (zero nodeResults, null output). Dispatch to the autonomous
      // runtime (the ReAct loop) instead so the agent actually runs and can
      // reach its built-in tools (wait, ask_user, request_approval, memory).
      if (runsOnAutonomousRuntime(agent)) {
        const problem = autonomousInputProblem(invokeDto.input);
        if (problem) {
          throw new HttpException({ success: false, message: problem, error: 'INVALID_INPUT' }, HttpStatus.BAD_REQUEST);
        }
        const source = typeof invokeDto.metadata?.source === 'string' ? invokeDto.metadata.source.slice(0, 64) : 'api';
        // Files attached in Try it or the Run dialog, checked before anything starts.
        const sent = await invokeAttachments(this.files, { organizationId, userId, agentId: id }, invokeDto.attachments);
        const run = await this.runtimeService.startRun(
          id,
          organizationId,
          userId,
          inputWithAttachmentLines(invokeDto.input, sent.lines),
          {
            principal,
            metadata: { source },
            ...(callbackUrl ? { callbackUrl } : {}),
            ...(sent.parts.length ? { attachments: sent.parts } : {}),
          },
        );
        // Filed under the run and its conversation, as a channel's files are:
        // that is what retention and run deletion find them by.
        if (sent.fileIds.length && this.files) {
          await this.files.update({ id: In(sent.fileIds), organizationId }, { runId: run.id, ...(run.conversationId ? { conversationId: run.conversationId } : {}) });
        }
        return {
          success: true,
          data: run,
          message: 'Autonomous agent run started',
        };
      }

      // A workflow takes its files as `input.attachments` (attached-files.ts),
      // checked the same way first.
      const files = await invokeAttachments(this.files, { organizationId, userId, agentId: id }, invokeDto.attachments);
      const execution = await this.executionEngine.execute(
        agent,
        organizationId,
        userId,
        {
          input: files.parts.length ? { ...(invokeDto.input ?? {}), attachments: files.parts } : invokeDto.input,
          variables: invokeDto.variables,
          metadata: invokeDto.metadata,
          ...(callbackUrl ? { callbackUrl } : {}),
          principal,
        },
      );

      return {
        success: execution.status === 'completed',
        data: execution,
        message: execution.status === 'completed'
          ? 'Agent executed successfully'
          : `Agent execution ${execution.status}: ${execution.error || ''}`,
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_INVOKE_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post(':id/stream')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  @ApiOperation({ summary: 'Stream agent execution via SSE' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiBody({ description: 'Agent invocation input, variables, and metadata' })
  @ApiResponse({ status: 200, description: 'SSE stream of execution events' })
  @ApiResponse({ status: 400, description: 'Agent not active or invalid input' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (30 requests per minute)' })
  async streamAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ValidationPipe) invokeDto: InvokeAgentDto,
    @Request() req: any,
    @Res() res: Response,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        res.status(HttpStatus.BAD_REQUEST).json({
          success: false,
          message: 'No organization found',
          error: 'NO_ORGANIZATION',
        });
        return;
      }

      const userId = req.user.sub || req.user.id;
      const principal = userPrincipal(userId);
      const agent = await this.agentsService.getAgent(id, organizationId);
      // Before the stream opens, so a team agent the caller is not a member
      // for answers 404 like a missing one rather than an SSE error event.
      await this.runtimeService.executionAccess.assertCanExecute(principal, agent, 'Agent');

      // A draft runs here too (agent-invocation.ts, agentIsTryable).
      if (!agentIsTryable(agent)) {
        res.status(HttpStatus.BAD_REQUEST).json({
          success: false,
          message: new AgentNotActive(String(agent.status)).message,
          error: 'AGENT_NOT_ACTIVE',
        });
        return;
      }

      // Set SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      // Client disconnect handling. Two responsibilities:
      //   1. suppress further res.write() so EPIPE doesn't bubble
      //      into the engine's error path
      //   2. fire an AbortController whose signal is threaded all
      //      the way down through the engine, LLM provider calls,
      //      and tool HTTP calls, so a browser tab close actually
      //      cancels the real work instead of running the pipeline
      //      to completion and discarding the output
      let clientClosed = false;
      const abortController = new AbortController();
      const markClosed = () => {
        clientClosed = true;
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
      };
      req.on('close', markClosed);
      req.on('aborted', markClosed);

      const onEvent = (event: StreamEvent) => {
        if (clientClosed) return;
        const data = JSON.stringify(event);
        try {
          res.write(`event: ${event.type}\ndata: ${data}\n\n`);
        } catch {
          clientClosed = true;
        }
      };

      const execution = await this.executionEngine.execute(
        agent,
        organizationId,
        userId,
        {
          input: invokeDto.input,
          variables: invokeDto.variables,
          metadata: invokeDto.metadata,
          signal: abortController.signal,
          principal,
        },
        onEvent,
      );

      // Send final result (only if the client is still listening)
      if (!clientClosed) {
        res.write(`event: done\ndata: ${JSON.stringify({ executionId: execution.id, status: execution.status })}\n\n`);
        res.end();
      }
    } catch (error) {
      this.logger.error(`[STREAM] Agent stream failed: ${error.message}`, error.stack);
      // If headers haven't been sent yet, send error as JSON
      if (!res.headersSent) {
        res.status(error.status || HttpStatus.BAD_REQUEST).json({
          success: false,
          message: error.message,
          error: 'AGENT_STREAM_FAILED',
        });
      } else {
        // Headers already sent (SSE started), send error as SSE event
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ error: error.message })}\n\n`);
          res.end();
        } catch {
          // Client already gone — nothing to do.
        }
      }
    }
  }
}
