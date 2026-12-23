import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgentExecution } from '../../entities/agent-execution.entity';
import { traceFor, traceForRun } from './strategies/run-trace';
import {
  Controller,
  Optional,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  Res,
  ParseUUIDPipe,
  HttpStatus,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiBearerAuth, ApiBody } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';

import { AgentRuntimeService } from './agent-runtime.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PrivateAgentGuard } from '../../common/authorization/private-resource.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RbacAction, RBAC_PERMISSIONS } from '../../common/authorization/rbac-actions';
import { userPrincipal } from '../../common/authorization/execution-access.service';
import { CodeModeService } from '../code-mode/code-mode.service';
import { AgentRunDeletionService } from './agent-run-deletion.service';
import { resumeSeqOf, streamPosOf } from './run-stream-position';
import { writeRunStream } from './run-stream-writer';
import { openEventStream } from '../../common/utils/event-stream';
import { callbackUrlOf } from './run-callback.service';
import { ClientToolsService } from './client-tools.service';
import { normalizeClientTools, workspaceOf } from './client-tools';
import { startRunMetadata } from './run-source';

@Controller('agents')
@ApiTags('Agents')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PrivateAgentGuard)
export class AgentRunsController {
  private readonly logger = new Logger(AgentRunsController.name);

  constructor(
    private readonly runtimeService: AgentRuntimeService,
    // @Optional() so the harnesses that build this controller without the
    // execution repository keep resolving. Adding a required dependency to
    // a controller this widely constructed breaks every one of them, which
    // is a poor trade for one endpoint.
    @Optional()
    @InjectRepository(AgentExecution)
    private readonly executions?: Repository<AgentExecution>,
    // Optional for the same reason: run_code traces (code mode).
    @Optional() private readonly codeMode?: CodeModeService,
    // Optional for the same reason: "Delete run".
    @Optional() private readonly runDeletion?: AgentRunDeletionService,
    // Optional for the same reason: editor (client) tool results.
    @Optional() private readonly clientTools?: ClientToolsService,
  ) {}

  /**
   * Where this run's requests actually went.
   *
   * Derived from what the run already recorded rather than from a trace
   * nobody was writing: a node result carries the model that answered,
   * the ones tried before it, what the policy rejected, and the timings.
   */
  @Get(':id/executions/:executionId/trace')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Where a run\'s requests went, hop by hop' })
  async trace(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Request() req: any,
  ) {
    const organizationId = req.user?.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException(
        { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Scoped by agent as well as organization: without the agentId any
    // execution in the caller's org would resolve through any agent's URL.
    const execution = this.executions
      ? await this.executions.findOne({ where: { id: executionId, organizationId, agentId: id } })
      : null;
    if (execution) return { success: true, data: traceFor(execution) };

    // An autonomous run is an agent run, not an execution: its calls are
    // steps, and each records its routing. Same scoping (org and agent).
    const run = await this.runtimeService.getRun(executionId, organizationId, id).catch((err) => {
      if (err instanceof NotFoundException) return null;
      throw err;
    });
    if (run) return { success: true, data: traceForRun(run) };

    throw new HttpException(
      { success: false, message: 'Run not found', error: 'RUN_NOT_FOUND' },
      HttpStatus.NOT_FOUND,
    );
  }

  // ── Autonomous Agent Runs ──

  @Post(':id/runs')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  @ApiOperation({ summary: 'Start a new autonomous agent run' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiBody({ description: 'Run input, optional limits, and an optional callbackUrl the result is POSTed to when the run ends' })
  @ApiResponse({ status: 201, description: 'Run started, returns runId' })
  async startRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { input: any; maxSteps?: number; maxCostCents?: number; maxDurationMs?: number; conversationId?: string; callbackUrl?: string; clientTools?: unknown; workspace?: unknown; client?: unknown },
    @Request() req: any,
  ) {
    const callbackUrl = callbackUrlOf(body);
    // Checked before anything is started: a malformed declaration is a 400.
    const clientTools = normalizeClientTools(body?.clientTools);
    // Where the run came from (x-almyty-source: the chat CLI, the ACP server
    // and its editor), and the editor workspace by its folder's name: both
    // for the run page and the model, never in the user's message.
    const workspace = clientTools.length ? workspaceOf(body?.workspace) : null;
    const metadata = { ...startRunMetadata(req?.headers, body), ...(workspace ? { workspace } : {}) };
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const userId = req.user.sub || req.user.id;
      const run = await this.runtimeService.startRun(id, organizationId, userId, body.input, {
        maxSteps: body.maxSteps,
        maxCostCents: body.maxCostCents,
        maxDurationMs: body.maxDurationMs,
        conversationId: body.conversationId,
        ...(callbackUrl ? { callbackUrl } : {}),
        // Tools the caller runs itself (the ACP server's editor tools).
        ...(clientTools.length ? { clientTools } : {}),
        ...(Object.keys(metadata).length ? { metadata } : {}),
        principal: userPrincipal(userId),
      });

      return {
        success: true,
        data: run,
        message: 'Agent run started',
      };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUN_START_FAILED' },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Get(':id/runs')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'List runs for an agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  async listRuns(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Request() req?: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const result = await this.runtimeService.listRuns(
        id,
        organizationId,
        page ? Number(page) : 1,
        limit ? Number(limit) : 20,
      );

      return {
        success: true,
        data: result.data,
        pagination: { total: result.total, page: result.page, limit: result.limit, totalPages: result.totalPages },
      };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUNS_FETCH_FAILED' },
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get(':id/runs/:runId')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Get run status and steps' })
  async getRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Request() req: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      // Pass the :id path segment so the service asserts the run
      // actually belongs to this agent. Previously the :id was
      // decorative — any runId in the caller's org resolved through
      // any /agents/:id/runs/:runId URL.
      // Held calls' arguments with personal data hidden (run-log-privacy.ts).
      const run = await this.runtimeService.getRunForViewer(runId, organizationId, id);
      return { success: true, data: run };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUN_FETCH_FAILED' },
        error.status || HttpStatus.NOT_FOUND,
      );
    }
  }

  /**
   * Delete one finished run (AgentRunDeletionService): 404 for a run of
   * another agent or organization, 403 for someone who may see or run the
   * agent but not manage it, 409 for a run still going.
   */
  @Delete(':id/runs/:runId')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_UPDATE)
  @ApiOperation({ summary: 'Delete a finished run' })
  @ApiResponse({ status: 200, description: 'Run deleted' })
  @ApiResponse({ status: 403, description: 'May not manage this agent' })
  @ApiResponse({ status: 404, description: 'Run not found' })
  @ApiResponse({ status: 409, description: 'Run is still going' })
  async deleteRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Request() req: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }
      if (!this.runDeletion) {
        throw new HttpException('Deleting runs is not available here', HttpStatus.SERVICE_UNAVAILABLE);
      }
      const removed = await this.runDeletion.deleteRun(id, runId, organizationId, req.user.sub || req.user.id);
      return { success: true, data: removed, message: 'Run deleted' };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUN_DELETE_FAILED' },
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * The scripts a run ran (code mode): each with its code, logs, return
   * value, status, CPU time and change set. Access follows the run's agent
   * (PrivateAgentGuard on :id), and the run must be that agent's.
   */
  @Get(':id/runs/:runId/code-executions')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: "A run's run_code scripts" })
  async listCodeExecutions(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    await this.runtimeService.getRun(runId, organizationId, id);
    const data = this.codeMode ? await this.codeMode.forRun(runId, organizationId) : [];
    return { success: true, data };
  }

  /** One script of a run, with its call tree: the tool executions it made, in order. */
  @Get(':id/runs/:runId/code-executions/:codeExecutionId')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'A run_code script and the calls it made' })
  async getCodeExecution(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Param('codeExecutionId', ParseUUIDPipe) codeExecutionId: string,
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    await this.runtimeService.getRun(runId, organizationId, id);
    const found = this.codeMode ? await this.codeMode.withCalls(codeExecutionId, organizationId) : null;
    if (!found || found.execution.runId !== runId) throw new NotFoundException('Script not found');
    return { success: true, data: { ...found.execution, calls: found.calls } };
  }

  /**
   * Live progress of a run, as server-sent events.
   *
   * A viewer that says where it left off gets the run's history from its
   * event log first: with `?after=<seq>` (0 for the whole history), or the
   * `Last-Event-ID` header its EventSource sends when it reconnects, which
   * wins over the query. Every logged event is a `run.log` event whose SSE
   * id is its seq, sent in order, each once, then the live stream follows
   * with nothing dropped or repeated in between. Each live runtime event
   * then carries `pos`, its place on the run's event stream; `?live=<pos>`
   * (or `0`, the run's start) has them start after that one rather than
   * from now, for a client that shows tokens as they come. Without a seq,
   * the stream is what it always was: the live runtime events only.
   */
  @Get(':id/runs/:runId/stream')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'SSE stream of run progress, resumable from a seq' })
  async streamRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Request() req: any,
    @Res() res: Response,
    @Query('after') after?: string,
    @Query('live') live?: string,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        res.status(HttpStatus.BAD_REQUEST).json({ success: false, message: 'No organization found' });
        return;
      }

      const resumeAfter = resumeSeqOf(req.headers?.['last-event-id'], after);
      if (resumeAfter === 'invalid') {
        res.status(HttpStatus.BAD_REQUEST).json({ success: false, message: 'after must be a whole number of 0 or more' });
        return;
      }
      const liveAfter = streamPosOf(live);
      if (liveAfter === 'invalid') {
        res.status(HttpStatus.BAD_REQUEST).json({ success: false, message: 'live must be 0 or a stream position such as 1730000000000-0' });
        return;
      }

      // Verify run exists AND belongs to this agent path segment.
      await this.runtimeService.getRun(runId, organizationId, id);

      // Headers and an opening comment go out now, so no proxy holds the
      // stream until its first event (common/utils/event-stream.ts).
      openEventStream(res);

      // Stream events via Redis Streams (cross-pod)
      const abortController = new AbortController();
      req.on('close', () => abortController.abort());

      try {
        await writeRunStream(this.runtimeService, runId, res, abortController.signal, resumeAfter, liveAfter);
      } catch {
        // Stream ended or aborted
      }

      if (!res.writableEnded) {
        res.write(`event: done\ndata: {}\n\n`);
        res.end();
      }
    } catch (error) {
      if (!res.headersSent) {
        res.status(error.status || HttpStatus.BAD_REQUEST).json({ success: false, message: error.message });
      }
    }
  }

  @Post(':id/runs/:runId/input')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @ApiOperation({ summary: 'Send input to a waiting run (human-in-the-loop)' })
  async sendRunInput(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() body: { input: string },
    @Request() req: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const run = await this.runtimeService.sendInput(runId, organizationId, body.input, id);
      return { success: true, data: run, message: 'Input sent to run' };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUN_INPUT_FAILED' },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  /**
   * The outcome of a client tool call the run waits on (client-tools.ts):
   * `{ toolCallId, result }` or `{ toolCallId, error }`. Only from the
   * person who started the run; the run resumes once it waits on no other
   * call. 400 when the run does not wait on that call.
   */
  @Post(':id/runs/:runId/client-tool-results')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @ApiOperation({ summary: 'Hand back the outcome of an editor (client) tool call; resumes the run' })
  @ApiResponse({ status: 201, description: 'Outcome recorded' })
  @ApiResponse({ status: 400, description: 'The run is not waiting on that call' })
  @ApiResponse({ status: 403, description: 'Not the person who started the run' })
  async submitClientToolResult(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Body() body: { toolCallId: string; result?: string; error?: string },
    @Request() req: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }
      if (!this.clientTools) {
        throw new HttpException('Client tools are not available here', HttpStatus.SERVICE_UNAVAILABLE);
      }
      const run = await this.clientTools.submit({
        agentId: id,
        runId,
        organizationId,
        userId: req.user.sub || req.user.id,
        toolCallId: body?.toolCallId,
        result: body?.result,
        error: body?.error,
      });
      return { success: true, data: { id: run.id, status: run.status }, message: 'Tool result recorded' };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'CLIENT_TOOL_RESULT_FAILED' },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post(':id/runs/:runId/cancel')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_EXECUTE)
  @ApiOperation({ summary: 'Cancel a running run' })
  async cancelRun(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Request() req: any,
  ) {
    try {
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const run = await this.runtimeService.cancelRun(runId, organizationId, id, req.user.sub || req.user.id);
      return { success: true, data: run, message: 'Run cancelled' };
    } catch (error) {
      throw new HttpException(
        { success: false, message: error.message, error: 'RUN_CANCEL_FAILED' },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }
}

// Kept importable from here, where they started (run-stream-position.ts).
export { resumeSeqOf, runLogEventOf } from './run-stream-position';