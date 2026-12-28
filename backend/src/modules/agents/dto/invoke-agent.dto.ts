import { ArrayMaxSize, IsArray, IsOptional, IsObject, IsString, IsUUID, MaxLength } from 'class-validator';

/** The most files one invoke attaches (the channels' limit, ChannelAttachmentReader.MAX_ATTACHMENTS). */
export const MAX_INVOKE_ATTACHMENTS = 5;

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

  /**
   * Files that go with the input: ids of files the caller uploaded to
   * `POST /files/upload` and has not sent with anything yet. An autonomous
   * run gets them on its first message the way a channel's files arrive
   * (ChannelAttachmentReader.fromFiles); a workflow run gets them as
   * `input.attachments` (attached-files.ts inputAttachments).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_INVOKE_ATTACHMENTS)
  @IsUUID('all', { each: true })
  attachments?: string[];
}

/**
 * Why an autonomous agent cannot start on this `input`, or null when it can.
 * An autonomous run starts from a task: `input.message`, or any other field
 * that says what to do. A missing `input` (the whole body sent as the input,
 * `{ message }` instead of `{ input: { message } }`) failed deep in the run
 * start with "Cannot read properties of undefined (reading 'filter')", and an
 * empty object started a run with nothing to do.
 */
export function autonomousInputProblem(input: unknown): string | null {
  const example = 'Send the task as { "input": { "message": "..." } }.';
  if (input === undefined || input === null) return `input is required. ${example}`;
  if (typeof input === 'string') return input.trim() ? null : `input must not be empty. ${example}`;
  if (typeof input !== 'object' || Array.isArray(input)) return `input must be an object. ${example}`;
  const values = Object.values(input as Record<string, unknown>).filter(
    (v) => v !== undefined && v !== null && !(typeof v === 'string' && !v.trim()),
  );
  return values.length ? null : `input is empty, so the agent has no task. ${example}`;
}
