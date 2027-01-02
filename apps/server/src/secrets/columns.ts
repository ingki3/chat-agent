/**
 * Every text column of the schema, and how known secrets are kept out of it (review round 26). A column holding
 * user-supplied or runtime text is scrubbed on every write (`write`: where) and again by the background rescrub
 * when a secret is registered (`rescrub`: how its value is read); anything else is exempt, with the reason.
 * `test/known-secrets.test.ts` checks that this list names every text column the migrations create — a new column
 * cannot be added without deciding.
 *
 * Rescrub kinds: `text` a plain string; `name` a file name — a plain string whose stem may have been cut before its
 * extension, masked at that end too (files/store.ts `scrubName`, #376 U1 review); `deep` JSON, value by value; `parts`
 * a message's parts (text parts as one text); `content` an artifact version's content (canonical JSON for
 * chart/table/document, else text).
 *
 * #297: what is stored is checked as it is stored — the final string, not only each value before it is serialized
 * (JSON's escaping and a mask can each make a registered value; secrets/serialized.ts). A text column's masking is
 * repeated until nothing is left (`scrubKnown`); a JSON column with user, model or transcript text is written through
 * the final check of its JSON text — `FINAL_JSON_COLUMNS` below names where, and the test keeps it equal to the
 * columns rescrubbed as JSON (`deep`, `parts`).
 */
export type RescrubKind = "text" | "name" | "deep" | "parts" | "content";
export type ColumnRule = { write: string; rescrub: RescrubKind } | { exempt: string };

const ID = { exempt: "an id or a reference to one (server-generated)" };
const ENUM = { exempt: "a fixed value from a closed set (role, status, kind, runtime, code)" };
const HASH = { exempt: "a hash of other data (never the data itself)" };
const CIPHER = { exempt: "ciphertext (AES-256-GCM); its plaintext is registered on encrypt/decrypt" };

export const TEXT_COLUMNS: Record<string, ColumnRule> = {
  "__drizzle_migrations.hash": HASH,
  "sessions.id": HASH,
  "sessions.user_id": ID,
  "settings.key": { exempt: "a setting name chosen by the server" },
  "settings.value": { exempt: "server settings (thresholds, keys); secret ones are ciphertext" },
  "users.id": ID,
  // Accepted limitation (round 27, decided by the coordinator): emails are identifiers the admin chooses or the
  // provider issues; a known secret inside one is not a realistic leak path. Scrubbing would break sign-in, hashing
  // would break the admin screen and the Access sync (#36). Every response that shows one is still scrubbed.
  "users.email": {
    exempt:
      "accepted limitation: the sign-in identifier (exact match on login, admin screen, Access sync); responses are scrubbed",
  },
  "users.name": { write: "UserStore.create / update", rescrub: "text" },
  "users.role": ENUM,
  "users.password_hash": HASH,
  "users.permissions": { exempt: "permission flags (JSON of booleans and ids)" },
  "users.default_runtime": ENUM,
  "users.initial_defaults": { exempt: "runtime and model ids (validated against the catalogue)" },
  "users.defaults": { exempt: "runtime and model ids (validated against the catalogue)" },
  "conversations.id": ID,
  "conversations.owner_id": ID,
  "conversations.title": {
    write: "ConversationStore.create / rename / append (auto title) / setAutoTitle",
    rescrub: "text",
  },
  "conversations.title_source": ENUM,
  "conversations.kind": ENUM,
  "conversations.forked_from": ID,
  "conversations.last_runtime": ENUM,
  "conversations.runtime": ENUM,
  "conversations.model": {
    exempt: "a model id from the runtime's catalogue (checked by RunAccess before it is stored)",
  },
  "conversations.effort": ENUM,
  "conversations.new_result_message_id": ID,
  "conversations.fallback_notice": {
    exempt: "runtime and model ids (checked by RunAccess before they are stored)",
  },
  "messages.id": ID,
  "messages.conversation_id": ID,
  "messages.role": ENUM,
  "messages.parts": { write: "ConversationStore.append / updateMessage (storedParts)", rescrub: "parts" },
  "messages.search_text": { write: "ConversationStore (from the scrubbed parts)", rescrub: "text" },
  "messages.runtime": ENUM,
  "messages.model": ENUM,
  "messages.effort": ENUM,
  "messages.connection_id": ID,
  "messages.status": ENUM,
  "messages.replaces": ID,
  "messages.superseded_by": ID,
  "runtime_sessions.id": ID,
  "runtime_sessions.conversation_id": ID,
  "runtime_sessions.runtime": ENUM,
  "runtime_sessions.connection_id": ID,
  "runtime_sessions.external_session_id": {
    exempt: "the runtime's own session id (opaque, never shown; resuming needs it exact)",
  },
  "runtime_sessions.last_message_id": ID,
  "runtime_sessions.instructions_hash": HASH,
  "runtime_sessions.model": {
    exempt: "a model id from the runtime's catalogue (the run's model, checked by RunAccess)",
  },
  "runtime_sessions.summary_id": ID,
  "runtime_sessions.doc_versions": { exempt: "document ids and version numbers (JSON, built by the server)" },
  "conversation_summaries.id": ID,
  "conversation_summaries.conversation_id": ID,
  "conversation_summaries.through_message_id": ID,
  "conversation_summaries.covered_hash": HASH,
  // Model output about the conversation: may repeat anything that was said in it.
  "conversation_summaries.summary": { write: "SummaryStore.save (scrubKnown)", rescrub: "text" },
  "conversation_summaries.runtime": ENUM,
  "conversation_summaries.model": {
    exempt: "a model id from the runtime's catalogue (the summary model, checked by RunAccess)",
  },
  "conversation_summaries.run_id": ID,
  "run_events.run_id": ID,
  "run_events.data": {
    write: "RunManager.emit (every event, storedJson), replay as one stream",
    rescrub: "deep",
  },
  "runs.id": ID,
  "runs.conversation_id": ID,
  "runs.user_id": ID,
  "runs.user_message_id": ID,
  "runs.assistant_message_id": ID,
  "runs.status": ENUM,
  "runs.error_code": ENUM,
  "runs.runtime": ENUM,
  "runs.model": ENUM,
  "runs.effort": ENUM,
  "runs.idempotency_key": { exempt: "the client's retry key, stored as its SHA-256 only (round 27)" },
  "runs.instructions": { exempt: "template version ids" },
  "runs.connection_id": ID,
  "runs.summary_divider_id": ID,
  "error_log.source": ENUM,
  "error_log.code": ENUM,
  "error_log.category": ENUM,
  "error_log.user_id": ID,
  "error_log.conversation_id": ID,
  "error_log.run_id": ID,
  "error_log.runtime": ENUM,
  "error_log.tool": { exempt: 'a known tool name or "other" (toolLabel)' },
  "error_log.route": { exempt: "a registered route pattern (observability/policy.ts)" },
  "notification_prefs.user_id": ID,
  "notification_prefs.quiet_start": { exempt: "HH:MM, validated" },
  "notification_prefs.quiet_end": { exempt: "HH:MM, validated" },
  "notification_prefs.time_zone": { exempt: "an IANA zone name, validated" },
  "notifications.id": ID,
  "notifications.user_id": ID,
  "notifications.kind": ENUM,
  "notifications.title": { write: "NotificationService.publish", rescrub: "text" },
  "notifications.body": { write: "NotificationService.publish", rescrub: "text" },
  "notifications.url": { write: "NotificationService.publish", rescrub: "text" },
  "notifications.ref_kind": ENUM,
  "notifications.ref_id": ID,
  "notifications.push_state": ENUM,
  "notifications.dedupe_key": {
    exempt: "built by the server from ids and a time (`schedule-run:<id>`, `schedule-warning:<id>@<ms>`)",
  },
  "push_subscriptions.id": ID,
  "push_subscriptions.user_id": ID,
  "push_subscriptions.session_id": HASH,
  "push_subscriptions.endpoint_hash": HASH,
  "push_subscriptions.secret": CIPHER,
  "push_subscriptions.label": { write: "NotificationService.subscribe", rescrub: "text" },
  "push_session_state.session_id": HASH,
  "connection_limits.connection_id": ID,
  "connection_limits.scope": {
    exempt: "a limit scope chosen by the server (all, family:<name>, model:<catalogue id>)",
  },
  "connections.id": ID,
  "connections.runtime": ENUM,
  "connections.auth_type": ENUM,
  "connections.scope": ENUM,
  "connections.owner_id": ID,
  "connections.created_by": ID,
  "connections.label": { write: "ConnectionStore.create / update / createLogin", rescrub: "text" },
  "connections.secret": CIPHER,
  "connections.hint": { exempt: "the credential masked to its last 4 characters (mask())" },
  "connections.status": ENUM,
  "connections.last_test_code": ENUM,
  "connections.account_email": {
    exempt:
      "accepted limitation (as users.email): the provider account's email from its own token; responses are scrubbed",
  },
  "runtime_policies.user_id": ID,
  "runtime_policies.runtime": ENUM,
  "runtime_policies.models": { exempt: "model ids (validated against the catalogue)" },
  "runtime_policies.efforts": { exempt: "effort ids (validated)" },
  "usage_records.user_id": ID,
  "usage_records.conversation_id": ID,
  "usage_records.run_id": ID,
  "usage_records.runtime": ENUM,
  "usage_records.model": ENUM,
  "usage_records.connection_id": ID,
  "usage_records.purpose": ENUM,
  "usage_records.auth_type": ENUM,
  // #238: OpenRouter's generation id — checked `gen-[0-9A-Za-z-]` (GENERATION_ID) and for known secrets before it is
  // stored (#754), never free text.
  "usage_records.media_generation_id": {
    exempt: "OpenRouter's generation id (validated `gen-…` shape, no known secret)",
  },
  "usage_records.media_settlement": ENUM,
  "sources.id": ID,
  "sources.user_id": ID,
  "sources.conversation_id": ID,
  "sources.run_id": ID,
  "sources.kind": ENUM,
  "sources.provider": ENUM,
  "sources.url": { write: "SourceStore.addPage / addSearchResult", rescrub: "text" },
  "sources.final_url": { write: "SourceStore.addPage", rescrub: "text" },
  "sources.title": { write: "SourceStore.addPage / addSearchResult", rescrub: "text" },
  "sources.site": { write: "SourceStore.addPage / addSearchResult", rescrub: "text" },
  "sources.published_at": { write: "SourceStore.addPage / addSearchResult", rescrub: "text" },
  "sources.content_type": { write: "SourceStore.addPage", rescrub: "text" },
  "sources.body_hash": HASH,
  "sources.body": { write: "SourceStore.addPage", rescrub: "text" },
  "sources.snippet": { write: "SourceStore.addSearchResult", rescrub: "text" },
  "artifact_versions.artifact_id": ID,
  "artifact_versions.title": { write: "ArtifactStore.create / update", rescrub: "text" },
  "artifact_versions.language": { write: "ArtifactStore.create / update", rescrub: "text" },
  "artifact_versions.content": { write: "ArtifactStore.create / update", rescrub: "content" },
  "artifact_versions.content_hash": HASH,
  "artifact_versions.run_id": ID,
  "finance_chart_pairs.run_id": ID,
  "finance_chart_pairs.table_id": ID,
  "finance_chart_pairs.chart_id": ID,
  "artifacts.id": ID,
  "artifacts.user_id": ID,
  "artifacts.conversation_id": ID,
  "artifacts.message_id": ID,
  "artifacts.run_id": ID,
  "artifacts.kind": ENUM,
  "artifacts.title": { write: "ArtifactStore.create / update", rescrub: "text" },
  "artifacts.language": { write: "ArtifactStore.create / update", rescrub: "text" },
  "price_tables.prices": { exempt: "numbers per model, entered by the admin and validated" },
  "price_tables.created_by": ID,
  "finance_results.message_id": ID,
  "finance_results.conversation_id": ID,
  "finance_results.run_id": ID,
  // No longer written (#185); old rows are still rescrubbed.
  "finance_results.evidence": { write: "none since #185 (was FinanceResultStore.save)", rescrub: "deep" },
  // Citations (#25): the snippet is model output about page text, the quote is page text.
  "citations.id": ID,
  "citations.run_id": ID,
  "citations.conversation_id": ID,
  "citations.user_id": ID,
  "citations.source_id": ID,
  "citations.status": ENUM,
  "citations.snippet": { write: "CitationStore.cite / citeFile", rescrub: "text" },
  "citations.snippet_key": {
    exempt: "a hash of the normalised snippet, no plaintext; recomputed with it on rescrub",
  },
  "citations.quote": { write: "CitationStore.cite / citeFile", rescrub: "text" },
  // File citations (#48): the cited upload, and where the passage is (the sheet name of an XLSX cell is file text).
  "citations.file_id": ID,
  // Its `textHash` (#24) is a hash over the cited unit's text: no value to mask, so it is dropped instead whenever
  // that file's stored text changes — the file rescrub and re-extraction (`forgetCitedTextHashes`, review #123 2차;
  // #297: each locator written again through the column's final check).
  "citations.locator": {
    write: "CitationStore.citeFile, fork copy, forgetCitedTextHashes (storedOrReplaced)",
    rescrub: "deep",
  },
  // #186 review 4차: a hash of the cited unit's text and marks — no value to mask; a rescrub changes the unit's text,
  // so the hash simply stops matching (the carried number and the viewer's exact range are then not claimed).
  "citations.unit_hash": HASH,
  // Uploads (#22): the user's file name is scrubbed on write and rescrubbed. The file bytes are on disk, not in a
  // column, and are stored as they came (the user's own document — docs/ops.md §24).
  "files.id": ID,
  "files.user_id": ID,
  "files.conversation_id": ID,
  "files.message_id": ID,
  "files.upload_id": { exempt: "the client's upload id, a UUID checked on upload (UPLOAD_ID_HEADER)" },
  // A name cut to its 200 characters keeps, of a secret registered after it was stored, only the start the cut left
  // before its extension — the rescrub masks it at that end too (`name`, #376 U1 review).
  "files.name": {
    write: "FileStore.add / addAll / addGenerated (maskedName, inside the lock)",
    rescrub: "name",
  },
  "files.kind": ENUM,
  "files.media_type": { exempt: "the media type of the detected kind (FILE_KINDS, server-chosen)" },
  "files.sha256": HASH,
  // 답변 안 출처 이미지 (#307): written with the file (WebImages.attach → FileStore.addGenerated commit), copied by a
  // fork (WebImageStore.copy) — scrubbed on every write.
  "web_images.file_id": ID,
  "web_images.caption": { write: "WebImageStore.insert / copy (scrubbed)", rescrub: "text" },
  "web_images.site": { write: "WebImageStore.insert / copy (scrubbed)", rescrub: "text" },
  "web_images.page_url": { write: "WebImageStore.insert / copy (scrubbed)", rescrub: "text" },
  // Extracted text of uploads (#48): file text, scrubbed on write and rescrubbed; the rest is the server's own.
  "file_extracts.file_id": ID,
  "file_extracts.status": ENUM,
  "file_extracts.code": ENUM,
  "file_extracts.ocr": ENUM,
  "file_extracts.extractor": { exempt: "the extractor's version tag (a server constant)" },
  "file_segments.file_id": ID,
  "file_segments.locator": { write: "FileExtracts.store (storedLocator: storedOrReplaced)", rescrub: "deep" },
  "file_segments.text": { write: "FileExtracts.store (scrubKnown)", rescrub: "text" },
  "file_segments.marks": {
    exempt: "offsets, boxes, column numbers and cell references the extractor computed (no file text)",
  },
  // Cancelled uploads not yet arrived (review #102 7차): ids only.
  "upload_cancellations.user_id": ID,
  "upload_cancellations.upload_id": { exempt: "the client's upload id, a UUID checked on cancel" },
  // Schedules (#33): the name and the prompt are the user's text; the timing fields are validated values.
  "schedules.id": ID,
  "schedules.owner_id": ID,
  "schedules.name": { write: "ScheduleStore.create / edit", rescrub: "text" },
  "schedules.prompt": { write: "ScheduleStore.create / edit", rescrub: "text" },
  "schedules.type": ENUM,
  "schedules.date": { exempt: "YYYY-MM-DD, validated" },
  "schedules.time": { exempt: "HH:MM, validated" },
  "schedules.weekdays": { exempt: "JSON of weekday numbers 0–6, validated" },
  "schedules.cron": {
    exempt: "a cron expression of digits and * , - / (validated by the parser, nothing else gets in)",
  },
  "schedules.time_zone": { exempt: "an IANA zone name, validated" },
  "schedules.skills": { exempt: "skill names from the catalogue (validated)" },
  "schedules.runtime": ENUM,
  "schedules.model": {
    exempt: "a model id from the runtime's catalogue (checked by RunAccess before it is stored)",
  },
  "schedules.effort": ENUM,
  "schedules.conversation_id": ID,
  "schedule_runs.id": ID,
  "schedule_runs.schedule_id": ID,
  "schedule_runs.run_key": { exempt: "built by the server from the schedule id and a time" },
  "schedule_runs.trigger": ENUM,
  "schedule_runs.status": ENUM,
  "schedule_runs.outcome": ENUM,
  "schedule_runs.error_code": ENUM,
  "schedule_runs.output_ref": { exempt: "a handler's reference (id-shaped, checked by the engine)" },
  "schedule_runs.result_ref": { exempt: "a handler's reference (id-shaped, checked by the engine)" },
  // Schedule proposals (#55): the tool's name and prompt are runtime text; the rest is validated or ids.
  "schedule_attempts.schedule_run_id": ID,
  "schedule_attempts.conversation_id": ID,
  "schedule_attempts.user_message_id": ID,
  "schedule_attempts.assistant_message_id": ID,
  "schedule_attempts.chat_run_id": ID,
  "schedule_results.schedule_run_id": ID,
  "schedule_results.conversation_id": ID,
  "schedule_results.message_id": ID,
  "schedule_proposals.id": ID,
  "schedule_proposals.owner_id": ID,
  "schedule_proposals.conversation_id": ID,
  "schedule_proposals.run_id": ID,
  "schedule_proposals.name": { write: "ScheduleProposalStore.create", rescrub: "text" },
  "schedule_proposals.prompt": { write: "ScheduleProposalStore.create", rescrub: "text" },
  "schedule_proposals.timing": {
    exempt:
      "a ScheduleTiming parsed by its schema (type, HH:MM, a calendar date, weekday numbers, a cron of digits and * , - /)",
  },
  "schedule_proposals.time_zone": { exempt: "an IANA zone name, validated" },
  "schedule_proposals.skills": { exempt: "skill names from the catalogue (validated)" },
  "schedule_proposals.status": ENUM,
  "schedule_proposals.schedule_id": ID,
  // 관심 종목 (#31): removed in #187, the table retained for rollback compatibility only (db/schema.ts). Nothing
  // writes it any more; any row left from before is still rescrubbed in place (masked), so a value registered as a
  // secret later does not stay in it. Goes with the table in a later release.
  "watchlist_items.id": ID,
  "watchlist_items.user_id": ID,
  "watchlist_items.market": ENUM,
  "watchlist_items.symbol": { write: "none since #187 (retained table)", rescrub: "text" },
  "watchlist_items.name": { write: "none since #187 (retained table)", rescrub: "text" },
  // Family shares (#29): ids, closed sets and hashes only — no shared text is copied into these tables (the
  // projection reads the original rows, which stay scrubbed by their own rules).
  "shares.id": ID,
  "shares.owner_id": ID,
  "shares.item_kind": ENUM,
  "shares.item_id": ID,
  "shares.conversation_id": ID,
  "shares.audience": ENUM,
  "shares.mode": ENUM,
  "shares.boundary_message_id": ID,
  "share_targets.share_id": ID,
  "share_targets.user_id": ID,
  "share_snapshots.share_id": ID,
  "share_snapshots.item_type": ENUM,
  "share_snapshots.item_id": ID,
  "share_snapshots.digest": HASH,
  // Read receipts, result-notification choices and fork provenance (#52): ids and closed sets only. The fork's copied
  // text goes into the ordinary tables (messages, files, artifacts, sources) through their scrubbed writes.
  "share_views.share_id": ID,
  "share_views.user_id": ID,
  "share_subscriptions.share_id": ID,
  "share_subscriptions.user_id": ID,
  "forks.id": ID,
  "forks.user_id": ID,
  "forks.conversation_id": ID,
  "forks.share_id": ID,
  "forks.source_conversation_id": ID,
  "forks.source_item_kind": ENUM,
  "forks.source_item_id": ID,
  "fork_items.fork_id": ID,
  "fork_items.item_type": ENUM,
  "fork_items.source_id": ID,
  "fork_items.copy_id": ID,
  "deletion_jobs.id": ID,
  "deletion_jobs.kind": ENUM,
  "deletion_jobs.conversation_id": ID,
  "deletion_jobs.runtime": ENUM,
  "deletion_jobs.connection_id": ID,
  "deletion_jobs.user_id": ID,
  "deletion_jobs.external_session_id": { exempt: "the runtime's own session id (a UUID it generated)" },
  // 내 지침 (#144): the documents' text is the user's or the admin's own writing. A direct edit holding a known secret
  // is refused (400 doc_secret) before anything is written; every write is scrubbed as well (MemoryStore), and the
  // background rescrub covers what was stored before a secret was registered.
  "memory_documents.id": ID,
  "memory_documents.owner_id": ID,
  "memory_documents.kind": ENUM,
  "memory_items.id": ID,
  "memory_items.document_id": ID,
  "memory_items.text": { write: "MemoryStore (saveDoc / addItems, scrubKnown)", rescrub: "text" },
  "memory_items.author": ENUM,
  "memory_item_sources.item_id": ID,
  "memory_item_sources.message_id": ID,
  "memory_item_sources.conversation_id": ID,
  "memory_versions.document_id": ID,
  "memory_versions.author": ENUM,
  "memory_versions.actor_id": ID,
  "memory_versions.content": { write: "MemoryStore (every new version, scrubKnown)", rescrub: "text" },
  "memory_versions.item_ids": { exempt: "item ids (JSON array of server-generated ids)" },
  // 대화 중 기억해줘 (#145): the card's lines are runtime text (the model wrote them from the user's message). A known
  // secret is refused before a decision is stored; every write is scrubbed as well (MemoryProposals).
  "memory_prefs.user_id": ID,
  "memory_prefs.apply_mode": ENUM,
  "memory_proposals.id": ID,
  "memory_proposals.owner_id": ID,
  "memory_proposals.conversation_id": ID,
  "memory_proposals.run_id": ID,
  "memory_proposals.mode": ENUM,
  "memory_proposals.forced": ENUM,
  "memory_proposals.base": { exempt: "document kinds and version numbers (JSON)" },
  "memory_proposals.applied": { exempt: "document kinds and version numbers (JSON)" },
  "memory_proposal_decisions.proposal_id": ID,
  "memory_proposal_decisions.doc": ENUM,
  "memory_proposal_decisions.action": ENUM,
  "memory_proposal_decisions.item_id": ID,
  "memory_proposal_decisions.text": { write: "MemoryProposals.create (scrubKnown)", rescrub: "text" },
  "memory_proposal_decisions.before": { write: "MemoryProposals.create (scrubKnown)", rescrub: "text" },
  "memory_proposal_decisions.sources": { exempt: "message ids, revisions and conversation ids (JSON)" },
  "memory_proposal_decisions.target_sources": {
    exempt: "message ids, revisions and conversation ids (JSON)",
  },
  "memory_proposal_decisions.status": ENUM,
  // 기억 정리 (#146): ids, fixed codes and numbers — the only free text is the admin's prompt.
  "memory_proposals.origin": ENUM,
  "memory_proposal_decisions.merge_ids": { exempt: "item ids (JSON array of server-generated ids)" },
  "memory_message_seq.message_id": ID,
  "memory_message_seq.user_id": ID,
  "memory_seq_counters.user_id": ID,
  "dreaming_users.user_id": ID,
  "dreaming_users.time": { exempt: "HH:MM, validated" },
  "dreaming_users.runtime": ENUM,
  "dreaming_users.connection_id": ID,
  "dreaming_users.model": {
    exempt:
      "a model id of an allowed connection·model pair (checked against the admin's list before it is stored)",
  },
  "dreaming_users.prompt": { write: "DreamingStore.setPrompt (scrubKnown)", rescrub: "text" },
  "dreaming_days.user_id": ID,
  "dreaming_days.date": { exempt: "a calendar date (YYYY-MM-DD) the server computes" },
  "dreaming_days.state": ENUM,
  "dreaming_days.trigger": ENUM,
  "dreaming_runs.id": ID,
  "dreaming_runs.user_id": ID,
  "dreaming_runs.date": { exempt: "a calendar date (YYYY-MM-DD) the server computes" },
  "dreaming_runs.idem_key": { exempt: "dreaming:<user id>:<date>:<attempt> — ids and numbers only" },
  "dreaming_runs.trigger": ENUM,
  "dreaming_runs.status": ENUM,
  "dreaming_runs.code": ENUM,
  "dreaming_runs.counts": { exempt: "counts only (JSON of numbers and booleans, never text)" },
  "dreaming_runs.runtime": ENUM,
  "dreaming_runs.model": {
    exempt: "a model id from the runtime's catalogue (checked when the admin saves it)",
  },
  "dreaming_runs.connection_id": ID,
  "dreaming_queue.user_id": ID,
  "dreaming_queue.message_id": ID,
  "dreaming_queue.doc": ENUM,
  "dreaming_prompts.content": {
    write: "DreamingStore.savePrompt of #146 (scrubKnown; no new versions since #188)",
    rescrub: "text",
  },
  "dreaming_prompts.author_id": ID,
  // #36: the Access sync — emails (the same accepted limitation as `users.email`), codes and Cloudflare revisions.
  "access_syncs.id": ID,
  "access_syncs.status": ENUM,
  "access_syncs.reasons": { exempt: "fixed reason codes (JSON array)" },
  "access_syncs.mode": ENUM,
  "access_syncs.base_revision": HASH,
  "access_syncs.final_emails": {
    exempt: "accepted limitation (as users.email): the Access allow-list emails; responses are scrubbed",
  },
  "access_syncs.added": { exempt: "accepted limitation (as users.email): emails; responses are scrubbed" },
  "access_syncs.removed": { exempt: "accepted limitation (as users.email): emails; responses are scrubbed" },
  "access_syncs.error_code": ENUM,
  "access_syncs.confirmed_by": ID,
  "access_syncs.revokes": {
    exempt: "accepted limitation (as users.email): emails with a fixed result code; responses are scrubbed",
  },
  "admin_email_changes.id": ID,
  "admin_email_changes.user_id": ID,
  "admin_email_changes.old_email": {
    exempt: "accepted limitation (as users.email): the admin's sign-in email; responses are scrubbed",
  },
  "admin_email_changes.new_email": {
    exempt: "accepted limitation (as users.email): the admin's sign-in email; responses are scrubbed",
  },
  "admin_email_changes.state": ENUM,
  // Public artifact links (#204): ids and the token's hash only — the token itself is never stored, and no visitor
  // data (IP, user agent, referrer) is kept.
  "public_links.id": ID,
  "public_links.token_hash": HASH,
  "public_links.owner_id": ID,
  "public_links.artifact_id": ID,
  // 깊이 조사 (#211): the question, the plan, the checkpoint (notes quote page and file text) and the clarifying
  // exchange are user, model or page text — scrubbed on every write (ResearchStore) and again by the rescrub.
  "research_jobs.id": ID,
  "research_jobs.conversation_id": ID,
  "research_jobs.owner_id": ID,
  "research_jobs.message_id": ID,
  "research_jobs.status": ENUM,
  "research_jobs.backend": ENUM,
  "research_jobs.kind": ENUM,
  "research_jobs.question": { write: "ResearchStore.create (scrubKnown)", rescrub: "text" },
  "research_jobs.file_ids": { exempt: "file ids (JSON array, checked against the conversation's files)" },
  "research_jobs.clarify_question": { write: "ResearchStore.update (scrubKnown)", rescrub: "text" },
  "research_jobs.clarify_answer": { write: "ResearchStore.update (scrubKnown)", rescrub: "text" },
  "research_jobs.plan": { write: "ResearchStore.update (jsonForStore)", rescrub: "deep" },
  "research_jobs.state": { write: "ResearchStore.create / update (jsonForStore)", rescrub: "deep" },
  "research_jobs.result": { exempt: "ids, counts and flags only (JSON)" },
  "research_jobs.error_code": ENUM,
  // 영상 생성 (#238 stage 3, review item 6): the prompt is the user's text — checked by the egress predicate before the
  // card is stored (a prompt carrying a known secret makes no card), scrubbed on write and again by the rescrub.
  "video_jobs.id": ID,
  "video_jobs.conversation_id": ID,
  "video_jobs.owner_id": ID,
  "video_jobs.message_id": ID,
  "video_jobs.run_id": ID,
  "video_jobs.status": ENUM,
  "video_jobs.model": {
    exempt: "a model id from OpenRouter's video catalog (the admin's choice, checked there)",
  },
  "video_jobs.prompt": { write: "VideoJobs.card (carriesSecret, scrubKnown)", rescrub: "text" },
  "video_jobs.lengths": {
    exempt: "numbers only, checked as they are stored (VideoJobs.lengths: carriesSecret, jsonHolds)",
  },
  "video_jobs.resolution": { exempt: "a resolution from the model's record (`<n>p`)" },
  "video_jobs.aspect_ratio": { exempt: "an aspect ratio from the model's record (`w:h`)" },
  "video_jobs.settings_revision": { exempt: "a random token the server made (media.settings_revision)" },
  "video_jobs.key_mark": { exempt: "`env` or `admin:<random token>` — never the key or derived from it" },
  "video_jobs.first_frame_file_id": ID,
  "video_jobs.usage_key": ID,
  "video_jobs.remote_id": { exempt: "OpenRouter's job id (validated `gen-vid-…`)" },
  "video_jobs.file_id": ID,
  "video_jobs.error_code": ENUM,
  "video_jobs.lease_boot": { exempt: "a random process id the server made (the engine's lease)" },
  // 멀티미디어 합성 (#238 stage 4, review R12): the timeline's subtitle texts are the user's — checked by the egress
  // predicate at the call (a timeline carrying a known secret makes no job), scrubbed on write and again by the rescrub.
  // The ASS (the MP4's track) and the WebVTT are made from this one column; `plan_json` holds no user text.
  "compose_jobs.id": ID,
  "compose_jobs.conversation_id": ID,
  "compose_jobs.owner_id": ID,
  "compose_jobs.message_id": ID,
  "compose_jobs.run_id": ID,
  "compose_jobs.status": ENUM,
  "compose_jobs.timeline_json": {
    write: "ComposeJobs.prepare (carriesSecret, jsonForStore)",
    rescrub: "deep",
  },
  "compose_jobs.plan_json": {
    exempt: "numbers, fixed options and server-made file names worked out by the server (no user text)",
  },
  "compose_jobs.file_id": ID,
  "compose_jobs.error_code": ENUM,
  "compose_jobs.boot": { exempt: "a random process id the server made" },
  // 회의록 모드 (#273): the transcribed words are the one column with meeting content — scrubbed when stored (joined
  // with the piece before, so a secret said across two pieces is found), again on every read and by the rescrub.
  "meetings.conversation_id": ID,
  "meetings.owner_id": ID,
  "meetings.status": ENUM,
  "meetings.recorder_session": HASH,
  "meetings.live_speakers": { exempt: "speaker numbers and times (JSON of numbers, made by the server)" },
  "meetings.final_pass": ENUM,
  "meetings.minutes_run_id": ID,
  "meetings.minutes_artifact_id": ID,
  "meetings.final_file_id": ID,
  "meetings.error_code": ENUM,
  "meetings.boot": { exempt: "a random process id the server made" },
  "meetings.source_lang": ENUM,
  "meetings.target_lang": ENUM,
  "meetings.translation_connection_id": ID,
  "meetings.translation_halted": ENUM,
  "meeting_pieces.id": ID,
  "meeting_pieces.meeting_id": ID,
  "meeting_pieces.status": ENUM,
  "meeting_pieces.sha256": HASH,
  "meeting_pieces.segments": {
    write:
      "MeetingService.store (maskStream: knownMasks over the held words and the unit joined); rescrubbed per meeting in order",
    rescrub: "deep",
  },
  "meeting_pieces.error_code": ENUM,
  "meeting_speaker_names.meeting_id": ID,
  "meeting_speaker_names.name": { write: "MeetingService.setName, nameTool (scrubKnown)", rescrub: "text" },
  "meeting_speaker_names.line": { exempt: "a transcript line's numbers (`seq.index`, made by the server)" },
  // 실시간 번역 (#287): a confirmed line's translation — made only from masked words, masked again (the batch's lines
  // joined) before it is stored and at every read; rescrubbed as text; hidden and made again when its source changes.
  "meeting_translation_targets.meeting_id": ID,
  "meeting_translation_targets.target_lang": ENUM,
  "meeting_translation_targets.connection_id": ID,
  "meeting_translation_targets.revoked": ENUM,
  "meeting_translations.meeting_id": ID,
  "meeting_translations.target_lang": ENUM,
  "meeting_translations.text": {
    write:
      "MeetingTranslator.commit (knownMasks over the meeting's translations joined in seq.index order, maskTexts); rescrubbed per meeting in that order",
    rescrub: "text",
  },
  "meeting_translations.source_fp": HASH,
  "meeting_translations.status": ENUM,
  "meeting_translations.error_code": ENUM,
};

/**
 * #297: the JSON columns with user, model or transcript text, and every write of each — through the final check of its
 * JSON text (secrets/serialized.ts): masked value by value with its keys kept, held to its structure (`keptStructure`
 * with `columnSpec`: only the column's body text fields may change, every id, kind, number and reference byte for byte,
 * and its schema still accepts it), then its text checked as stored. The rescrub checks them the same way
 * (`rescrubValue`): a value that cannot be masked in place gets the column's approved replacement (secrets/serialized.ts
 * `replacementOf`, PR #346 r5) — the very functions below store new writes too, so a new write and the rescrub never
 * differ; a new write that would keep nothing of what it was (a research plan or checkpoint, a timeline, a message's
 * parts past their parts' replacement) is refused instead (spec C6). The readers of each take it.
 */
export const FINAL_JSON_COLUMNS: Record<string, string> = {
  "messages.parts": "ConversationStore.append / updateMessage (storedParts)",
  "run_events.data": "RunManager.emit (storedJson)",
  "meeting_pieces.segments":
    "MeetingService.storedSegs (every write and the remask: storedSegments, never refused — the rescrub's too) — times and speaker numbers are the server's (SEGMENT_NUMBERS)",
  "research_jobs.plan": "ResearchStore.update (jsonForStore)",
  "research_jobs.state": "ResearchStore.create / update (jsonForStore)",
  "citations.locator":
    "CitationStore.citeFile, fork copy (storedOrReplaced); forgetCitedTextHashes (each locator written again on a file's rescrub and re-extraction, storedOrReplaced)",
  "file_segments.locator":
    "FileExtracts.store (storedLocator: storedOrReplaced, after the sheet name is capped; no place `{}` when not even that — as rescrubFiles) — read by files/text.ts placeOf only",
  "compose_jobs.timeline_json": "ComposeJobs.prepare / recordEnded (jsonForStore)",
  "finance_results.evidence": "none since #185 (the rescrub checks it, its replacement {})",
};
