import type { FastifyInstance } from "fastify";

/**
 * 확정 사항 7 (#273): a meeting conversation — its questions and its whole transcript — is its owner's only. It is
 * never shared, forked or linked publicly; of what it holds only the finished minutes artifact may be (stage ④ sets
 * `minutes_artifact_id`). True when sharing this (the conversation, or one artifact of it) must be refused.
 */
export function meetingPrivate(app: FastifyInstance, conversationId: string, artifactId?: string): boolean {
  if (app.conversations?.get(conversationId)?.kind !== "meeting") return false;
  if (artifactId === undefined) return true;
  const minutes = app.meetings?.get(conversationId)?.minutesArtifactId ?? null;
  return minutes === null || minutes !== artifactId;
}
