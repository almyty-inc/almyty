import { IsString, IsOptional, IsUrl, MinLength, MaxLength, IsObject, Validate } from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OrganizationSettings } from '../../../entities/organization.entity';
import { OrganizationSettingsConstraint } from './organization-settings.dto';

import { stripHtmlTransform as stripHtml } from '../../../common/security/strip-tags';

export class CreateOrganizationDto {
  @ApiProperty({
    description: 'Organization name',
    example: 'Acme Corporation',
  })
  @Transform(stripHtml)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ApiPropertyOptional({
    description: 'Organization URL slug (auto-generated if not provided)',
    example: 'acme-corp',
  })
  @Transform(stripHtml)
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  slug?: string;

  @ApiPropertyOptional({
    description: 'Organization description',
    example: 'Leading provider of innovative solutions',
  })
  @Transform(stripHtml)
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional({
    description: 'Organization website URL',
    example: 'https://acme.com',
  })
  @IsOptional()
  @IsUrl()
  website?: string;

  @ApiPropertyOptional({
    description: 'Organization logo URL',
    example: 'https://acme.com/logo.png',
  })
  @IsOptional()
  @IsUrl()
  logo?: string;

  @ApiPropertyOptional({
    description: 'Organization settings an admin may set: defaultRouting, egressAllowlist, allowUserScopedConnections. Plan limits are not writable.',
    example: {
      egressAllowlist: ['models.internal.example'],
      allowUserScopedConnections: true,
    },
  })
  @IsOptional()
  @IsObject()
  @Validate(OrganizationSettingsConstraint)
  settings?: OrganizationSettings;

  @ApiPropertyOptional({
    description: 'Default agent configuration applied to all agents in this organization',
    example: {
      personality: 'Be professional and concise.',
      rules: 'Never share internal data.',
      maxCostPerRun: 100,
      maxStepsPerRun: 50,
    },
  })
  @IsOptional()
  @IsObject()
  agentDefaults?: {
    personality?: string;
    rules?: string;
    maxCostPerRun?: number;
    maxCostPerRunByCurrency?: Record<string, number>;
    maxStepsPerRun?: number;
  };
}