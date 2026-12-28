import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  ParseUUIDPipe,
  ValidationPipe,
  HttpStatus,
  HttpException,
  Logger,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiParam, ApiBody, ApiBearerAuth } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsEnum, IsNumber, IsUUID, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

import { AgentsService, AgentSearchFilters } from './agents.service';
import { AgentRuntimeService } from './agent-runtime.service';
import { CreateAgentDto } from './dto/create-agent.dto';
import { UpdateAgentDto } from './dto/update-agent.dto';
import { CreateFromTemplateDto } from './dto/create-from-template.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { PrivateAgentGuard } from '../../common/authorization/private-resource.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RbacAction, RBAC_PERMISSIONS } from '../../common/authorization/rbac-actions';
import { AgentStatus } from '../../entities/agent.entity';
import { AgentRole } from '../../entities/agent-role.entity';
import { withRunStats } from './agent-run-stats';

class AgentSearchQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(AgentStatus)
  status?: AgentStatus;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsEnum(['name', 'createdAt', 'updatedAt', 'totalExecutions'])
  sortBy?: 'name' | 'createdAt' | 'updatedAt' | 'totalExecutions';

  @IsOptional()
  @IsEnum(['ASC', 'DESC'])
  sortOrder?: 'ASC' | 'DESC';

  /** Only agents that have every tool of this API ("All tools"), for the notice on the API page. */
  @IsOptional()
  @IsUUID()
  allToolsOfApi?: string;
}

@Controller('agents')
@ApiTags('Agents')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PrivateAgentGuard)
export class AgentsController {
  private readonly logger = new Logger(AgentsController.name);

  constructor(
    private readonly agentsService: AgentsService,
    private readonly runtimeService: AgentRuntimeService,
    @InjectRepository(AgentRole) private readonly agentRoles: Repository<AgentRole>,
  ) {}

  @Post()
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_CREATE)
  @ApiOperation({ summary: 'Create a new agent' })
  @ApiBody({ description: 'Agent configuration including name, pipeline, and settings' })
  @ApiResponse({ status: 201, description: 'Agent created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async createAgent(
    @Body(ValidationPipe) createAgentDto: CreateAgentDto,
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

      const userId = req.user.sub || req.user.id;
      const agent = await this.agentsService.createAgent(
        createAgentDto,
        organizationId,
        userId,
      );

      return {
        success: true,
        data: agent,
        // Not refusals: what the person should know about what they saved.
        warnings: await this.agentsService.saveWarnings(agent).catch(() => []),
        message: 'Agent created successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_CREATION_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  /**
   * The caller's own draft from a catalog template: where a "Build this"
   * link lands after sign-up or sign-in. An unknown id is a 404 the page
   * ignores; only the template's words, steps and the tools it ships are copied.
   */
  @Post('from-template')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_CREATE)
  @ApiOperation({ summary: 'Create your own draft agent from a template' })
  @ApiResponse({ status: 201, description: 'Draft created, or the one made from this template in the last day returned' })
  @ApiResponse({ status: 404, description: 'No template with that id' })
  async createFromTemplate(
    @Body(ValidationPipe) body: CreateFromTemplateDto,
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException(
        { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
        HttpStatus.BAD_REQUEST,
      );
    }
    const userId = req.user.sub || req.user.id;
    try {
      const { agent, created } = await this.agentsService.createFromTemplate(body.templateId, organizationId, userId, {
        models: body.models,
        settings: body.settings,
        // A try page's sealed token of what the visitor set (template-handoff.ts).
        handoff: body.handoff,
      });
      return { success: true, data: agent, created };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: error.status === HttpStatus.NOT_FOUND ? 'TEMPLATE_NOT_FOUND' : 'AGENT_CREATION_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Get()
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Get all agents for organization' })
  @ApiResponse({ status: 200, description: 'Agents retrieved successfully' })
  async getAgents(
    @Query(ValidationPipe) query: AgentSearchQueryDto,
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

      const filters: AgentSearchFilters = {
        ...query,
        organizationId,
        caller: { id: req.user.id },
      };

      const result = await this.agentsService.getAgents(filters);
      // Each agent's numbers come from the runs it still has.
      const stats = await this.agentsService.runStats(result.data.map((a) => a.id));

      return {
        success: true,
        data: result.data.map((a) => withRunStats(a, stats.get(a.id))),
        pagination: {
          total: result.total,
          page: result.page,
          limit: result.limit,
          totalPages: result.totalPages,
        },
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENTS_FETCH_FAILED',
        },
        error.status || HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('templates')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Get pre-built agent templates' })
  @ApiResponse({ status: 200, description: 'Templates retrieved successfully' })
  getTemplates() {
    return {
      success: true,
      data: this.agentsService.getTemplates(),
    };
  }

  @Post('import')
  @Roles('admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_CREATE)
  @ApiOperation({ summary: 'Import an agent from JSON' })
  @ApiBody({ description: 'Exported agent JSON data' })
  @ApiResponse({ status: 201, description: 'Agent imported successfully' })
  @ApiResponse({ status: 400, description: 'Invalid import data' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async importAgent(
    @Body() body: any,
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

      const userId = req.user.sub || req.user.id;
      const agent = await this.agentsService.importAgent(body, organizationId, userId);

      return {
        success: true,
        data: agent,
        message: 'Agent imported successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_IMPORT_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Get(':id')
  @Roles('viewer', 'member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Get agent by ID' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiResponse({ status: 200, description: 'Agent retrieved successfully' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async getAgent(
    @Param('id', ParseUUIDPipe) id: string,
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

      const userId = req.user.sub || req.user.id;
      const agent = await this.agentsService.getAgent(id, organizationId, { id: userId });
      // Who may manage this agent is the server's rule (org admin, owner,
      // or a lead of its team); the detail page shows manage controls by it.
      const viewerCanManage = await this.agentsService.viewerCanManage(agent, userId);
      // The header's numbers come from the runs the agent still has.
      const stats = (await this.agentsService.runStats([agent.id])).get(agent.id);

      return {
        success: true,
        data: { ...withRunStats(agent, stats), viewerCanManage },
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_FETCH_FAILED',
        },
        error.status || HttpStatus.NOT_FOUND,
      );
    }
  }

  @Patch(':id')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_UPDATE)
  @ApiOperation({ summary: 'Update agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiBody({ description: 'Agent fields to update' })
  @ApiResponse({ status: 200, description: 'Agent updated successfully' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async updateAgent(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ValidationPipe) updateAgentDto: UpdateAgentDto,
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

      const userId = req.user.sub || req.user.id;
      const agent = await this.agentsService.updateAgent(id, updateAgentDto, organizationId, userId);

      return {
        success: true,
        data: agent,
        // Not refusals: what the person should know about what they saved.
        warnings: await this.agentsService.saveWarnings(agent).catch(() => []),
        message: 'Agent updated successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_UPDATE_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Delete(':id')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_DELETE)
  @ApiOperation({ summary: 'Delete agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiResponse({ status: 200, description: 'Agent deleted successfully' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async deleteAgent(
    @Param('id', ParseUUIDPipe) id: string,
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

      const userId = req.user.sub || req.user.id;
      await this.agentsService.deleteAgent(id, organizationId, userId);

      return {
        success: true,
        message: 'Agent deleted successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_DELETE_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Get(':id/readiness')
  @Roles('member', 'admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_READ)
  @ApiOperation({ summary: 'Check workflow model setup without making a model call' })
  async getReadiness(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) throw new HttpException('No organization found', HttpStatus.BAD_REQUEST);
    return { success: true, data: await this.agentsService.getReadiness(id, organizationId, req.user.sub || req.user.id) };
  }

  @Post(':id/activate')
  @Roles('admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_UPDATE)
  @ApiOperation({ summary: 'Activate agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiResponse({ status: 200, description: 'Agent activated successfully' })
  @ApiResponse({ status: 400, description: 'Agent cannot be activated' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async activateAgent(
    @Param('id', ParseUUIDPipe) id: string,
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

      const agent = await this.agentsService.activateAgent(id, organizationId, req.user.sub || req.user.id);

      return {
        success: true,
        data: agent,
        message: 'Agent activated successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_ACTIVATION_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post(':id/deactivate')
  @Roles('admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_UPDATE)
  @ApiOperation({ summary: 'Deactivate agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiResponse({ status: 200, description: 'Agent deactivated successfully' })
  @ApiResponse({ status: 400, description: 'Agent cannot be deactivated' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async deactivateAgent(
    @Param('id', ParseUUIDPipe) id: string,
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

      const agent = await this.agentsService.deactivateAgent(id, organizationId, req.user.sub || req.user.id);

      return {
        success: true,
        data: agent,
        message: 'Agent deactivated successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'AGENT_DEACTIVATION_FAILED',
        },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }

  @Post(':id/duplicate')
  @Roles('admin', 'owner')
  @RbacAction(RBAC_PERMISSIONS.AGENTS_CREATE)
  @ApiOperation({ summary: 'Duplicate agent' })
  @ApiParam({ name: 'id', description: 'Agent ID' })
  @ApiResponse({ status: 201, description: 'Agent duplicated successfully' })
  @ApiResponse({ status: 404, description: 'Agent not found' })
  async duplicateAgent(
    @Param('id', ParseUUIDPipe) id: string,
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

      const original = await this.agentsService.getAgent(id, organizationId, { id: req.user.sub || req.user.id });
      if (!original) {
        throw new HttpException(
          { success: false, message: 'Agent not found', error: 'NOT_FOUND' },
          HttpStatus.NOT_FOUND,
        );
      }

      // Everything that makes the agent behave as it does comes across;
      // its name, keys, channels, run history and memories do not
      // (agent-duplicate.ts). The copy keeps the original's scope, so a
      // private agent's copy (and the private tools it references) stays
      // private to its owner.
      const duplicate = await this.agentsService.duplicateAgent(original, organizationId, req.user.id);

      // Roles live in their own table, so copying the agent row left them
      // behind -- while `settings.execution.strategyKey` came across. The
      // copy therefore kept the strategy and lost every role that
      // strategy needs, and opened on "No roles yet" with every strategy
      // reporting a missing slot. A duplicate that cannot run is not a
      // duplicate.
      const originalRoles = await this.agentRoles.find({ where: { organizationId, agentId: id } });
      if (originalRoles.length) {
        await this.agentRoles.save(
          originalRoles.map(role =>
            this.agentRoles.create({
              organizationId,
              agentId: duplicate.id,
              key: role.key,
              displayName: role.displayName,
              requirement: role.requirement,
              binding: role.binding,
            }),
          ),
        );
      }

      return {
        success: true,
        data: duplicate,
        message: 'Agent duplicated successfully',
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        { success: false, message: error.message, error: 'AGENT_DUPLICATION_FAILED' },
        error.status || HttpStatus.BAD_REQUEST,
      );
    }
  }
}
