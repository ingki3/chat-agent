import { EventEmitter } from "node:events";

/**
 * In-process domain events. `user-access-changed` fires when a user's sessions are revoked or their role
 * changes, so long-lived connections (SSE, #12) can close or re-check permissions.
 */
export type UserAccessChanged = {
  userId: string;
  reason: "deactivated" | "role_changed" | "password_changed" | "session_ended";
};

/** Sharing of a resource changed (e.g. share revoked, #29): open streams on it must re-check access. */
export type ResourceAccessChanged = {
  kind: string;
  id: string;
  /** The conversation the change is in: streams on any resource of it (`ResourceRef.scope`) re-check too. */
  scope?: string;
};

/**
 * An admin changed what a user may use — their skills (one, or the whole list) or runtime policy — or, no user, a
 * server-wide skill switch (#287: work under way for them, a meeting's translation, is checked again at once).
 */
export type PermissionsChanged = { userId?: string };

/**
 * Where a user's runs may go changed by a write (#287 RC4): a conversation's settings, the defaults, a connection
 * (added, removed, tested, its credential or policy). Never a read such as the chip's preview.
 */
export type ApprovalsChanged = { userId?: string; conversationId?: string };

type EventMap = {
  "user-access-changed": [UserAccessChanged];
  "approvals-changed": [ApprovalsChanged];
  "permissions-changed": [PermissionsChanged];
  "resource-access-changed": [ResourceAccessChanged];
};

export class AppEvents extends EventEmitter<EventMap> {}
