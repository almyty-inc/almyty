import { BadRequestException } from '@nestjs/common';
import { In, type Repository } from 'typeorm';

import type { AgentFile } from '../../entities/file.entity';
import { ChannelAttachmentReader, type ReadAttachments } from '../gateways/channels/channel-attachments.service';

/**
 * Files someone attaches to a run they start from the dashboard (Try it,
 * Run), by the ids `POST /files/upload` gave them.
 *
 * Each must be the caller's own upload, in this organization, for this
 * agent (or for none), and not sent with anything yet: one that is not
 * refuses the lot, before a run is started or anything is spent. They then
 * reach the run the way a channel's files do (ChannelAttachmentReader
 * .fromFiles): a line naming each file on the message, and a reference each
 * that the model call resolves into what that model can read
 * (llm-providers/message-attachments.resolver.ts).
 */
export async function invokeAttachments(
  files: Pick<Repository<AgentFile>, 'find'> | undefined,
  scope: { organizationId: string; userId: string; agentId: string },
  ids: string[] | undefined,
): Promise<ReadAttachments> {
  const wanted = [...new Set(ids ?? [])];
  if (!wanted.length) return { lines: [], parts: [], fileIds: [] };
  if (!files) throw new BadRequestException('Attachments are not available here.');
  const rows = await files.find({ where: { id: In(wanted), organizationId: scope.organizationId } });
  const usable = rows.filter(
    (f) => f.uploadedBy === scope.userId && !f.conversationId && !f.runId && (!f.agentId || f.agentId === scope.agentId),
  );
  if (usable.length !== wanted.length) throw new BadRequestException('An attachment was not found. Upload it again.');
  // In the order they were attached.
  const byId = new Map(usable.map((f) => [f.id, f]));
  return ChannelAttachmentReader.fromFiles(wanted.map((id) => byId.get(id)!));
}

/**
 * The run's input with a line per attached file added to what was said:
 * the text itself, or an input's `message`. A run's transcript then shows
 * what came with the message, as a channel's does.
 */
export function inputWithAttachmentLines(input: unknown, lines: string[]): unknown {
  if (!lines.length) return input;
  if (typeof input === 'string') return ChannelAttachmentReader.textWith(input, lines);
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const said = (input as { message?: unknown }).message;
    return { ...(input as Record<string, unknown>), message: ChannelAttachmentReader.textWith(typeof said === 'string' ? said : '', lines) };
  }
  return input;
}
