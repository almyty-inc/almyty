import { IsOptional, IsObject, IsString, MaxLength } from 'class-validator';

export class InvokeAgentDto {
  @IsOptional()
  @IsObject()
  input?: Record<string, any>;

  @IsOptional()
  @IsObject()
  variables?: Record<string, any>;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, any>;

  /**
   * A URL the run's result is POSTed to when it ends (run-callback.service.ts).
   * Checked against the outbound URL rules by the controller.
   */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  callbackUrl?: string;
}
