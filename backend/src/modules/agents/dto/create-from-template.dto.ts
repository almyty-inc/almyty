import { IsObject, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import type { AgentModels } from '../autonomous-models';

/** `POST /agents/from-template`: the caller's own draft from a catalog template. */
export class CreateFromTemplateDto {
  @ApiProperty({ description: 'A template id from GET /agents/templates, e.g. ask-me-first' })
  @IsString()
  @MaxLength(64)
  @Matches(/^[a-z0-9][a-z0-9-]*$/)
  templateId!: string;

  /** The models the draft starts on, chosen among the caller's own connections (an autonomous template only). */
  @ApiPropertyOptional({ description: 'Autonomous models for the draft, among your own connections' })
  @IsOptional()
  @IsObject()
  models?: AgentModels;

  /** What the visitor set on the try page, e.g. { travelMinutes: 60 }: the template's declared numbers only, others dropped. */
  @ApiPropertyOptional({ description: 'Template settings, e.g. { "travelMinutes": 60 }' })
  @IsOptional()
  @IsObject()
  settings?: Record<string, number>;
}