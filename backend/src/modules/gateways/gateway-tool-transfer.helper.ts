import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InjectRedis } from '@nestjs-modules/ioredis';
import * as Redis from 'ioredis';

import { Gateway } from '../../entities/gateway.entity';
import { GatewayTool } from '../../entities/gateway-tool.entity';
import { User } from '../../entities/user.entity';
import { AuditAction, AuditResource } from '../../entities/audit-log.entity';
import { AuditLogService } from '../audit-log/audit-log.service';
import { gatewayServableTo, resourceServableThroughGateway } from './private-gateway';
import { ExecutionAccessService, userPrincipal } from '../../common/authorization/execution-access.service';
import { McpChangeBus } from '../mcp-events/mcp-change-bus.service';
import { utcpManualKeys } from '../mcp-events/tool-list-cache-keys';

/**
 * Copy / remove operations for gateway-tool associations.
 * Split out of GatewayToolService to keep the main service focused
 * on per-association CRUD.
 *
 * Each public method invalidates the gateway's UTCP manual (under
 * every exposure) and, through McpChangeBus, its MCP tools/list pages,
 * so a stale snapshot can't keep advertising tools that no longer
 * belong to the gateway.
 */
@Injectable()
export class GatewayToolTransferHelper {
  private readonly logger = new Logger(GatewayToolTransferHelper.name);

  constructor(
    @InjectRepository(GatewayTool)
    private readonly gatewayToolRepository: Repository<GatewayTool>,
    @InjectRepository(Gateway)
    private readonly gatewayRepository: Repository<Gateway>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly auditLogService: AuditLogService,
    @InjectRedis() private readonly redis: Redis.Redis,
    // Membership half of the gateway rule for team tools; @Optional() only
    // to keep positional spec harnesses' order.
    @Optional() private readonly executionAccess?: ExecutionAccessService,
    // Tells MCP (cached tools/list pages, listen streams) the gateway's tool
    // set changed. Optional for the positional spec harnesses.
    @Optional() private readonly changeBus?: McpChangeBus,
  ) {}

  async copyToolsFromGateway(
    sourceGatewayId: string,
    targetGatewayId: string,
    organizationId: string,
    userId: string,
    overrideExisting = false,
  ): Promise<{ copied: GatewayTool[]; skipped: Array<{ toolId: string; reason: string }> }> {
    try {
      const [sourceGateway, targetGateway] = await Promise.all([
        this.gatewayRepository.findOne({ where: { id: sourceGatewayId, organizationId } }),
        this.gatewayRepository.findOne({ where: { id: targetGatewayId, organizationId } }),
      ]);

      if (!sourceGateway || !gatewayServableTo(sourceGateway, userId)) {
        throw new NotFoundException('Source gateway not found');
      }

      if (!targetGateway || !gatewayServableTo(targetGateway, userId)) {
        throw new NotFoundException('Target gateway not found');
      }

      const user = await this.userRepository.findOne({
        where: { id: userId },
        relations: { organizationMemberships: true },
      });

      if (!user?.hasPermissionInOrganization(organizationId, 'manage_gateway_tools')) {
        throw new ForbiddenException('User does not have permission to manage gateway tools');
      }

      const sourceTools = await this.gatewayToolRepository.find({
        where: { gatewayId: sourceGatewayId },
        relations: { tool: true },
      });

      const existingTargetTools = await this.gatewayToolRepository.find({
        where: { gatewayId: targetGatewayId },
        select: { toolId: true },
      });

      const existingToolIds = new Set(existingTargetTools.map(t => t.toolId));

      const copied: GatewayTool[] = [];
      const skipped: Array<{ toolId: string; reason: string }> = [];

      for (const sourceTool of sourceTools) {
        // A tool only travels to a gateway whose scope covers it: a private
        // tool to a gateway private to its owner, a team tool to a gateway
        // scoped to its team -- and a team tool only for someone who may
        // run it (fails closed when that check is not wired).
        if (!resourceServableThroughGateway(targetGateway, sourceTool.tool)) {
          skipped.push({
            toolId: sourceTool.toolId,
            reason: sourceTool.tool?.visibility === 'team'
              ? 'Tool is visible to its team only; it can only be served through a gateway scoped to that team'
              : 'Tool is private; it can only be served through a gateway that is private to its owner',
          });
          continue;
        }
        if (sourceTool.tool?.visibility === 'team') {
          const decision = this.executionAccess
            ? await this.executionAccess.canExecute(userPrincipal(userId), sourceTool.tool)
            : { allowed: false };
          if (!decision.allowed) {
            skipped.push({ toolId: sourceTool.toolId, reason: 'Tool not found in this organization' });
            continue;
          }
        }
        if (existingToolIds.has(sourceTool.toolId) && !overrideExisting) {
          skipped.push({
            toolId: sourceTool.toolId,
            reason: 'Tool already exists in target gateway',
          });
          continue;
        }

        try {
          if (existingToolIds.has(sourceTool.toolId) && overrideExisting) {
            await this.gatewayToolRepository.delete({
              gatewayId: targetGatewayId,
              toolId: sourceTool.toolId,
            });
          }

          const newGatewayTool = this.gatewayToolRepository.create({
            gatewayId: targetGatewayId,
            toolId: sourceTool.toolId,
            isActive: sourceTool.isActive,
            overrides: sourceTool.overrides,
            permissions: sourceTool.permissions,
            transformations: sourceTool.transformations,
            metadata: sourceTool.metadata,
          });

          const savedGatewayTool = await this.gatewayToolRepository.save(newGatewayTool);
          copied.push(savedGatewayTool);
        } catch (error) {
          skipped.push({
            toolId: sourceTool.toolId,
            reason: `Failed to copy: ${error.message}`,
          });
        }
      }

      this.logger.log(
        `Copied tools from gateway '${sourceGateway.name}' to '${targetGateway.name}': ` +
          `${copied.length} copied, ${skipped.length} skipped`,
      );

      if (copied.length > 0) {
        await this.invalidateUtcpManualCache(targetGatewayId);
      }

      return { copied, skipped };
    } catch (error) {
      this.logger.error(`Failed to copy tools between gateways: ${error.message}`);
      throw error;
    }
  }

  async removeTool(gatewayId: string, toolId: string, organizationId: string): Promise<void> {
    try {
      const gateway = await this.gatewayRepository.findOne({
        where: { id: gatewayId, organizationId },
      });

      if (!gateway) {
        throw new NotFoundException('Gateway not found');
      }

      const gatewayTool = await this.gatewayToolRepository.findOne({
        where: { gatewayId, toolId },
      });

      if (!gatewayTool) {
        throw new NotFoundException('Tool not assigned to this gateway');
      }

      await this.gatewayToolRepository.remove(gatewayTool);

      this.logger.log(`Removed tool ${toolId} from gateway ${gatewayId}`);
      await this.invalidateUtcpManualCache(gatewayId);

      this.auditLogService.log({
        organizationId,
        userId: undefined,
        action: AuditAction.TOOL_REMOVE,
        resourceType: AuditResource.GATEWAY,
        resourceId: gatewayId,
        resourceName: gateway.name,
        details: { toolId },
      });
    } catch (error) {
      this.logger.error(`Failed to remove tool: ${error.message}`);
      throw error;
    }
  }

  async removeAllTools(gatewayId: string, organizationId: string): Promise<void> {
    try {
      const gateway = await this.gatewayRepository.findOne({
        where: { id: gatewayId, organizationId },
      });

      if (!gateway) {
        throw new NotFoundException('Gateway not found');
      }

      await this.gatewayToolRepository.delete({ gatewayId });

      this.logger.log(`Removed all tools from gateway ${gatewayId}`);
      await this.invalidateUtcpManualCache(gatewayId);
    } catch (error) {
      this.logger.error(`Failed to remove all tools: ${error.message}`);
      throw error;
    }
  }

  private async invalidateUtcpManualCache(gatewayId: string): Promise<void> {
    try {
      await this.redis.del(...utcpManualKeys(gatewayId));
    } catch (err: any) {
      this.logger.warn(`Failed to invalidate UTCP manual cache for gw=${gatewayId}: ${err.message}`);
    }
    // MCP's cached tools/list pages and listen streams, on any pod.
    await this.changeBus?.gatewayToolsChanged(gatewayId);
  }
}
