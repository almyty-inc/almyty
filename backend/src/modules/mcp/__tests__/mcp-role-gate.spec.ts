import 'reflect-metadata';
import { Reflector } from '@nestjs/core';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';

import { GUARDS_METADATA } from '@nestjs/common/constants';
import { McpController } from '../mcp.controller';
import { McpRootAuthGuard } from '../mcp-root-auth.guard';
import { McpTransportController } from '../controllers/mcp-transport.controller';
import { WorkerStreamController } from '../../runner/transport/worker-stream.controller';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { OrganizationRole } from '../../../entities/user-organization.entity';

// The MCP JSON-RPC surface carried @UseGuards(JwtAuthGuard) and nothing else:
// no RolesGuard, no @Roles. A `viewer` -- whose whole permission set is
// ['read', 'connections:read'] -- could therefore POST /mcp/tools/call, or
// POST /mcp with method 'tools/call', and execute any tool in the org,
// reaching the third-party APIs those tools front with the org's stored
// credentials on the org's bill. The dashboard equivalent,
// tools.controller.ts, gates list, read and execute alike at member+.
//
// Note RolesGuard returns true when neither @Roles nor @Permissions is
// present, so bolting the guard on without the decorator would have changed
// nothing -- these tests exercise the guard against the real metadata.
describe('MCP surface role gate', () => {
  const guard = new RolesGuard(new Reflector());

  const contextFor = (
    controller: any,
    handler: string,
    role: OrganizationRole,
  ): ExecutionContext => {
    const membership = {
      organizationId: 'org-1',
      role,
      hasPermission: () => role !== OrganizationRole.VIEWER,
    };
    const request = {
      method: 'POST',
      url: '/mcp',
      params: {},
      user: {
        id: 'u-1',
        currentOrganizationId: 'org-1',
        organizationMemberships: [membership],
      },
    };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => controller.prototype[handler],
      getClass: () => controller,
    } as unknown as ExecutionContext;
  };

  // Every authenticated handler on McpController. The per-method REST
  // routes (/mcp/tools/call and friends) are gone; POST /mcp is the one
  // door (GET and DELETE only answer 405 behind the same gate), and the
  // last test below keeps it that way.
  const mcpHandlers = ['handleMcp', 'streamNotSupported', 'sessionNotSupported'] as const;

  const transportHandlers = [
    'handleSse',
    'sendSseMessage',
    'handleServerSse',
    'getTransportStats',
  ] as const;

  describe('McpController', () => {
    it.each(mcpHandlers)('%s declares @Roles', (handler) => {
      const roles = Reflect.getMetadata(ROLES_KEY, McpController.prototype[handler]);
      expect(roles).toEqual(['member', 'admin', 'owner']);
    });

    it.each(mcpHandlers)('%s refuses a viewer', (handler) => {
      expect(() =>
        guard.canActivate(contextFor(McpController, handler, OrganizationRole.VIEWER)),
      ).toThrow(ForbiddenException);
    });

    it.each(mcpHandlers)('%s still admits a member', (handler) => {
      expect(guard.canActivate(contextFor(McpController, handler, OrganizationRole.MEMBER))).toBe(
        true,
      );
    });

    it('has no handler besides POST /mcp, its GET/DELETE 405s and the two unauthenticated probes', () => {
      const handlers = Object.getOwnPropertyNames(McpController.prototype).filter((n) => n !== 'constructor');
      expect(handlers.sort()).toEqual(['handleMcp', 'health', 'sessionNotSupported', 'streamNotSupported', 'wellKnown']);
    });

    // RolesGuard runs inside McpRootAuthGuard for sessions and API keys.
    it.each(mcpHandlers)('%s is behind McpRootAuthGuard', (handler) => {
      expect(Reflect.getMetadata(GUARDS_METADATA, McpController.prototype[handler])).toEqual([McpRootAuthGuard]);
    });

    it('leaves the unauthenticated probes ungated', () => {
      expect(Reflect.getMetadata(ROLES_KEY, McpController.prototype.health)).toBeUndefined();
      expect(Reflect.getMetadata(ROLES_KEY, McpController.prototype.wellKnown)).toBeUndefined();
    });
  });

  // The worker stream moved out of McpTransportController with the runner
  // split; its four handlers (the new route and the kept /mcp/streamable)
  // keep the same gate.
  describe('WorkerStreamController', () => {
    it.each(['post', 'open', 'legacyPost', 'legacyOpen'] as const)('%s refuses a viewer and admits a member', (handler) => {
      expect(Reflect.getMetadata(ROLES_KEY, WorkerStreamController.prototype[handler])).toEqual(['member', 'admin', 'owner']);
      expect(() => guard.canActivate(contextFor(WorkerStreamController, handler, OrganizationRole.VIEWER))).toThrow(
        ForbiddenException,
      );
      expect(guard.canActivate(contextFor(WorkerStreamController, handler, OrganizationRole.MEMBER))).toBe(true);
    });
  });

  describe('McpTransportController', () => {
    it.each(transportHandlers)('%s refuses a viewer', (handler) => {
      expect(
        () => guard.canActivate(contextFor(McpTransportController, handler, OrganizationRole.VIEWER)),
      ).toThrow(ForbiddenException);
    });

    it('broadcast sits at admin+, so a member is refused too', () => {
      expect(Reflect.getMetadata(ROLES_KEY, McpTransportController.prototype.broadcast)).toEqual([
        'admin',
        'owner',
      ]);
      expect(() =>
        guard.canActivate(contextFor(McpTransportController, 'broadcast', OrganizationRole.MEMBER)),
      ).toThrow(ForbiddenException);
      expect(
        guard.canActivate(contextFor(McpTransportController, 'broadcast', OrganizationRole.ADMIN)),
      ).toBe(true);
    });

    it('leaves the transport health probe ungated', () => {
      expect(
        Reflect.getMetadata(ROLES_KEY, McpTransportController.prototype.getTransportHealth),
      ).toBeUndefined();
    });
  });
});
