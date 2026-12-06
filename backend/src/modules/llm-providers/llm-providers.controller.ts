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
  Optional,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';

import { LlmProvidersService, CreateLlmProviderDto, UpdateLlmProviderDto, ChatRequest, LlmProviderSearchFilters } from './llm-providers.service';
import { LlmModelsHelper } from './llm-models.helper';
import { StarterModelService } from './starter-model.service';
import { getProviderDisplayName, getProviderDescription, getProviderFeatures, getProviderKeyUrl, getProviderDocsUrl } from './llm-provider-catalog';
import { connectFields, providerListsModels, staleVendorPriceListChecked } from './provider-profile';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PrivateProviderGuard } from './private-provider.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { LlmProviderType } from '../../entities/llm-provider.entity';
import {
  CreateLlmProviderBodyDto,
  ConnectLlmProviderBodyDto,
  UpdateLlmProviderBodyDto,
  ChatRequestBodyDto,
  LlmProviderSearchQueryDto,
} from './dto/llm-providers-controller.dto';
import { view as modelView } from '../model-catalog/model-catalog.controller';

/**
 * The status a failed handler answers with.
 *
 * Only our own HttpExceptions choose it. Every handler here used to pass
 * `error.status` through, and an axios error from the vendor carries the
 * vendor's status, so a provider rejecting its stored key answered this
 * API with 401 -- which the dashboard reads as "your session ended" and
 * signs the user out. Opening a model picker on a provider with a bad key
 * logged you out of almyty. Anything that is not ours takes the fallback.
 */
export function failureStatus(error: unknown, fallback: HttpStatus): number {
  return error instanceof HttpException ? error.getStatus() : fallback;
}

@Controller('llm-providers')
@ApiTags('LLM Providers')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PrivateProviderGuard)
export class LlmProvidersController {
  constructor(
    private readonly llmProvidersService: LlmProvidersService,
    private readonly modelsHelper: LlmModelsHelper,
    @Optional() private readonly starter?: StarterModelService,
  ) {}

  @Post()
  @Roles('admin', 'owner')
  @ApiOperation({ summary: 'Add a provider' })
  @ApiResponse({ status: 201, description: 'Provider added' })
  @ApiResponse({ status: 400, description: 'Invalid input data' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async createProvider(
    @Body(ValidationPipe) createDto: CreateLlmProviderBodyDto,
    @Request() req: any,
  ) {
    try {
      // Get organizationId from user's JWT token (first organization)
      const organizationId = req.user.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          {
            success: false,
            message: 'No organization found for user',
            error: 'NO_ORGANIZATION',
          },
          HttpStatus.BAD_REQUEST,
        );
      }

      const provider = await this.llmProvidersService.createProvider(
        createDto as CreateLlmProviderDto,
        organizationId,
        req.user.id
      );

      return {
        success: true,
        data: provider.toPublicView(),
        message: 'Provider added',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'PROVIDER_CREATION_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_REQUEST),
      );
    }
  }

  /**
   * Connect a provider: save it, check the key with a real call, and list
   * its models, in one request. On success every listed model is usable.
   * On failure nothing is saved and the answer says what went wrong in one
   * sentence (`message`), with the vendor's words (`detail`) and where to
   * get a key (`keyUrl`). `error` is KEY_REJECTED, CHECK_FAILED or
   * INVALID_CONFIGURATION.
   */
  @Post('connect')
  @Roles('admin', 'owner')
  @ApiOperation({ summary: 'Connect a provider: check the key and list its models' })
  @ApiResponse({ status: 201, description: 'Provider connected; its models are listed' })
  @ApiResponse({ status: 400, description: 'The key or the configuration did not pass the check; nothing was saved' })
  async connectProvider(
    @Body(ValidationPipe) body: ConnectLlmProviderBodyDto,
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException(
        { success: false, message: 'No organization found for user', error: 'NO_ORGANIZATION' },
        HttpStatus.BAD_REQUEST,
      );
    }
    try {
      const result = await this.llmProvidersService.connectProvider(body, organizationId, req.user.id);
      return {
        success: true,
        data: { provider: result.provider.toPublicView(), models: result.models.map(modelView), check: result.check },
        message: 'Provider connected',
      };
    } catch (error: any) {
      const response = error instanceof HttpException ? error.getResponse() : null;
      const coded = response && typeof response === 'object' ? (response as Record<string, any>) : {};
      throw new HttpException(
        {
          success: false,
          error: coded.code ?? 'INVALID_CONFIGURATION',
          message: typeof coded.message === 'string' ? coded.message : error.message,
          ...(coded.detail ? { detail: coded.detail } : {}),
          ...(coded.keyUrl ? { keyUrl: coded.keyUrl } : {}),
        },
        failureStatus(error, HttpStatus.BAD_REQUEST),
      );
    }
  }

  @Get()
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Get all providers for organization' })
  @ApiResponse({ status: 200, description: 'Providers' })
  async getProviders(
    @Query(ValidationPipe) query: LlmProviderSearchQueryDto,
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

      const filters: LlmProviderSearchFilters = {
        ...query,
        organizationId,
        caller: { id: req.user.id },
      };

      // An organization with no provider yet gets the starter connection
      // (when this server offers one), so its first agent can run.
      await this.starter?.ensureFor(organizationId);
      const result = await this.llmProvidersService.getProviders(filters);

      return {
        success: true,
        data: result,
        message: 'Providers',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'PROVIDERS_RETRIEVAL_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_REQUEST),
      );
    }
  }

  // Above ':providerId', which would otherwise take this path as an id.
  @Get('provider-types')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Get available provider types' })
  @ApiResponse({ status: 200, description: 'Provider types retrieved successfully' })
  async getProviderTypes() {
    const providerTypes = Object.values(LlmProviderType).map(type => ({
      type,
      name: getProviderDisplayName(type),
      description: getProviderDescription(type),
      features: getProviderFeatures(type),
      keyUrl: getProviderKeyUrl(type),
      docsUrl: getProviderDocsUrl(type),
      // False when the vendor serves no model list: connecting it then
      // needs the model to use (connect answers MODEL_REQUIRED otherwise).
      listsModels: providerListsModels(type),
      // What connecting it asks for besides the key, read off its profile.
      fields: connectFields(type),
      // Set when the vendor's own price list is older than
      // PRICE_LIST_STALE_DAYS: the date it was checked, for the UI to say.
      priceListChecked: staleVendorPriceListChecked(type),
    }));

    return {
      success: true,
      data: providerTypes,
      message: 'Provider types retrieved successfully',
    };
  }

  @Get(':providerId')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Get provider by ID' })
  @ApiResponse({ status: 200, description: 'Provider' })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  async getProvider(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Query('includeSecrets') includeSecrets: string,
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

      const showSecrets = includeSecrets === 'true';

      // Only admins/owners can see secrets
      const user = req.user;
      const canViewSecrets = showSecrets && user.roles &&
        (user.roles.includes('admin') || user.roles.includes('owner'));

      const provider = await this.llmProvidersService.getProvider(
        providerId,
        organizationId,
        canViewSecrets,
        { id: req.user.id },
      );

      return {
        success: true,
        data: provider,
        message: 'Provider',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'PROVIDER_NOT_FOUND',
        },
        failureStatus(error, HttpStatus.NOT_FOUND),
      );
    }
  }

  @Get(':providerId/usage')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Get provider usage stats' })
  async getProviderUsage(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException(
        {
          success: false,
          message:
            'Organization context required. Multi-org users must send the X-Organization-Id header.',
          error: 'NO_ORGANIZATION',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    const provider = await this.llmProvidersService.getProvider(providerId, organizationId);
    return {
      success: true,
      data: {
        totalRequests: provider.totalRequests || 0,
        successfulRequests: provider.successfulRequests || 0,
        failedRequests: (provider.totalRequests || 0) - (provider.successfulRequests || 0),
        totalTokensUsed: provider.totalTokensUsed || 0,
        totalCost: provider.totalCost || 0,
        lastRequestAt: provider.lastRequestAt,
        successRate: provider.totalRequests > 0
          ? ((provider.successfulRequests / provider.totalRequests) * 100).toFixed(1)
          : '0',
      },
      message: 'Usage stats retrieved',
    };
  }

  @Patch(':providerId')
  @Roles('admin', 'owner')
  @ApiOperation({ summary: 'Update provider' })
  @ApiResponse({ status: 200, description: 'Provider updated' })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async updateProvider(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body(ValidationPipe) updateDto: UpdateLlmProviderBodyDto,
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

      const provider = await this.llmProvidersService.updateProvider(
        providerId,
        updateDto as UpdateLlmProviderDto,
        organizationId,
        req.user.id
      );

      return {
        success: true,
        data: provider.toPublicView(),
        message: 'Provider updated',
      };
    } catch (error) {
      // A refusal with a code of its own (MODEL_IN_USE) keeps it, and what it names.
      const response = error instanceof HttpException ? error.getResponse() : null;
      const coded = response && typeof response === 'object' ? (response as Record<string, any>) : {};
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: typeof coded.code === 'string' ? coded.code : 'PROVIDER_UPDATE_FAILED',
          ...(Array.isArray(coded.agents) ? { agents: coded.agents, otherAgents: coded.otherAgents ?? 0, models: coded.models } : {}),
        },
        failureStatus(error, HttpStatus.BAD_REQUEST),
      );
    }
  }

  /**
   * The agents that use this connection, for the confirmation before it is
   * removed. Only agents you may see are named; the rest are counted.
   */
  @Get(':providerId/agents')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Agents that use this provider connection' })
  async agentsUsingProvider(@Param('providerId', ParseUUIDPipe) providerId: string, @Request() req: any) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException({ success: false, message: 'No organization found', error: 'NO_ORGANIZATION' }, HttpStatus.BAD_REQUEST);
    }
    return { success: true, data: await this.llmProvidersService.agentsUsingProvider(providerId, organizationId, req.user.id) };
  }

  @Delete(':providerId')
  @Roles('admin', 'owner')
  @ApiOperation({ summary: 'Remove a provider' })
  @ApiResponse({ status: 200, description: 'Provider removed' })
  @ApiResponse({ status: 404, description: 'Provider not found' })
  @ApiResponse({ status: 403, description: 'Insufficient permissions' })
  async deleteProvider(
    @Param('providerId', ParseUUIDPipe) providerId: string,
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

      await this.llmProvidersService.deleteProvider(providerId, organizationId, req.user.id);

      return {
        success: true,
        message: 'Provider removed',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'PROVIDER_DELETION_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_REQUEST),
      );
    }
  }

  @Post(':providerId/chat')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Chat with provider' })
  @ApiResponse({ status: 200, description: 'Chat response received successfully' })
  @ApiResponse({ status: 400, description: 'Invalid chat request' })
  async chat(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Body(ValidationPipe) chatRequest: ChatRequestBodyDto,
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

      const response = await this.llmProvidersService.chat(
        providerId,
        chatRequest as ChatRequest,
        organizationId,
        req.user.id
      );

      return {
        success: true,
        data: response,
        message: 'Chat response received successfully',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'CHAT_REQUEST_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_GATEWAY),
      );
    }
  }

  @Post(':providerId/test')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Test provider connection' })
  @ApiResponse({ status: 200, description: 'Connection test completed' })
  async performHealthCheck(
    @Param('providerId', ParseUUIDPipe) providerId: string,
    @Request() req: any,
  ) {
    try {
      // Thread the caller's current org through so the service can
      // refuse a cross-tenant test. Without this any member could
      // POST /llm-providers/<foreign-provider-id>/test and spend
      // another org's API credits on a probe call.
      const organizationId = req.user?.currentOrganizationId;
      if (!organizationId) {
        throw new HttpException(
          {
            success: false,
            message:
              'Organization context required. Multi-org users must send the X-Organization-Id header.',
            error: 'NO_ORGANIZATION',
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      // Check again: a connection that is off comes back on when the key
      // works and the caller may change it.
      const result = await this.llmProvidersService.performHealthCheck(
        providerId,
        organizationId,
        { reactivateFor: req.user?.id },
      );

      return {
        success: true,
        data: result,
        message: 'Connection test completed',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'CONNECTION_TEST_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_GATEWAY),
      );
    }
  }

  @Post('models/by-type')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Fetch available models by provider type and API key (for pre-creation)' })
  @ApiResponse({ status: 200, description: 'Models retrieved successfully' })
  async getModelsByType(
    @Body() body: { type: string; apiKey: string },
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

      // Ollama is keyless — /api/tags needs no credentials.
      if (!body.type || (!body.apiKey && body.type !== LlmProviderType.OLLAMA)) {
        throw new HttpException(
          { success: false, message: 'type and apiKey are required', error: 'INVALID_INPUT' },
          HttpStatus.BAD_REQUEST,
        );
      }

      const models = await this.modelsHelper.fetchModelsByType(
        body.type as any,
        body.apiKey,
      );

      return {
        success: true,
        data: models,
        message: 'Models fetched from provider API',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'MODELS_RETRIEVAL_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_GATEWAY),
      );
    }
  }

  @Post('test-connection')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Test a provider API key before saving (pre-creation)' })
  @ApiResponse({ status: 200, description: 'Connection test result' })
  async testConnection(
    @Body() body: { type: string; apiKey: string },
    @Request() req: any,
  ) {
    const organizationId = req.user.currentOrganizationId;
    if (!organizationId) {
      throw new HttpException(
        { success: false, message: 'No organization found', error: 'NO_ORGANIZATION' },
        HttpStatus.BAD_REQUEST,
      );
    }
    // Ollama is keyless — the probe hits the (public or explicitly
    // env-allowed) server's /api/tags without credentials.
    if (!body.type || (!body.apiKey && body.type !== LlmProviderType.OLLAMA)) {
      throw new HttpException(
        { success: false, message: 'type and apiKey are required', error: 'INVALID_INPUT' },
        HttpStatus.BAD_REQUEST,
      );
    }
    // Probe the provider by listing its models with the supplied key. A 200
    // with ok:false (rather than a thrown error) lets the dialog render a red
    // "invalid key" state without a network-error code path.
    const start = Date.now();
    try {
      const models = await this.modelsHelper.fetchModelsByType(
        body.type as any,
        body.apiKey,
      );
      return {
        success: true,
        data: { ok: true, latencyMs: Date.now() - start, modelCount: models.length },
        message: 'Connection successful',
      };
    } catch (error) {
      return {
        success: true,
        data: { ok: false, latencyMs: Date.now() - start, error: error.message },
        message: 'Connection failed',
      };
    }
  }

  @Get(':providerId/models')
  @Roles('member', 'admin', 'owner')
  @ApiOperation({ summary: 'Fetch available models dynamically from the provider API' })
  @ApiResponse({ status: 200, description: 'Models retrieved successfully' })
  async getProviderModels(
    @Param('providerId', ParseUUIDPipe) providerId: string,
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

      const provider = await this.llmProvidersService.getProvider(providerId, organizationId, true);
      const models = await this.modelsHelper.fetchModelsFromProvider(provider);

      return {
        success: true,
        data: models,
        message: 'Models fetched from provider API',
      };
    } catch (error) {
      throw new HttpException(
        {
          success: false,
          message: error.message,
          error: 'MODELS_RETRIEVAL_FAILED',
        },
        failureStatus(error, HttpStatus.BAD_GATEWAY),
      );
    }
  }

}
