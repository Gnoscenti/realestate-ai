import { getSql, type Sql } from "@/lib/db";
import { getVoiceRecordingOrigin } from "./config.server";
import { requireSoloVoiceWorkspace } from "./repository.server";
import type { VoiceCallRecord } from "./types";

interface VoiceCallRow {
  id: string;
  retell_call_id: string;
  from_number: string | null;
  to_number: string | null;
  status: VoiceCallRecord["status"];
  consent_state: VoiceCallRecord["consentState"];
  consent_recorded_at: string | Date | null;
  consent_evidence_source: VoiceCallRecord["consentEvidenceSource"];
  transcript: string | null;
  playable_recording_url: string | null;
  within_retention: boolean;
  provider_recording_expires_at: string | Date | null;
  caller_name: string | null;
  callback_number: string | null;
  appointment_time: string | Date | null;
  appointment_time_raw: string | null;
  urgency: VoiceCallRecord["urgency"];
  summary: string | null;
  duration_seconds: number | null;
  started_at: string | Date | null;
  ended_at: string | Date | null;
  created_at: string | Date;
}

function iso(value: string | Date | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(value: string): { createdAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      createdAt?: unknown;
      id?: unknown;
    };
    if (typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
      throw new Error("Invalid call cursor");
    }
    const date = new Date(parsed.createdAt);
    if (Number.isNaN(date.valueOf()) || !parsed.id) throw new Error("Invalid call cursor");
    return { createdAt: date.toISOString(), id: parsed.id };
  } catch {
    throw new Error("Invalid call cursor");
  }
}

function trustedRecordingUrl(source: string | null, origin: string | null): URL | null {
  if (!source || !origin) return null;
  try {
    const url = new URL(source);
    return url.origin === origin && url.protocol === "https:" && !url.username && !url.password
      ? url : null;
  } catch {
    return null;
  }
}

function toCall(row: VoiceCallRow, workspaceId: string, recordingOrigin: string | null): VoiceCallRecord {
  const accepted = row.consent_state === "accepted" && row.within_retention;
  const recordingExpiresAt = accepted
    ? iso(row.provider_recording_expires_at)
    : null;
  const recordingAvailable = Boolean(
    accepted &&
      trustedRecordingUrl(row.playable_recording_url, recordingOrigin) &&
      recordingExpiresAt &&
      new Date(recordingExpiresAt).valueOf() > Date.now(),
  );
  return {
    id: row.id,
    retellCallId: row.retell_call_id,
    // ANI is provider metadata, but it is still caller PII. Do not surface it
    // when the caller did not affirmatively consent.
    fromNumber: accepted ? row.from_number : null,
    toNumber: row.to_number,
    status: row.status,
    consentState: row.consent_state,
    consentRecordedAt: iso(row.consent_recorded_at),
    consentEvidenceSource: accepted ? row.consent_evidence_source : null,
    transcript: accepted ? row.transcript : null,
    recordingUrl: recordingAvailable
      ? `/api/voice/calls?${new URLSearchParams({ workspaceId, recording: row.id })}`
      : null,
    recordingExpiresAt,
    recordingAvailable,
    callerName: accepted ? row.caller_name : null,
    callbackNumber: accepted ? row.callback_number : null,
    appointmentTime: accepted ? iso(row.appointment_time) : null,
    appointmentTimeRaw: accepted ? row.appointment_time_raw : null,
    urgency: accepted ? row.urgency : null,
    summary: accepted ? row.summary : null,
    durationSeconds: row.duration_seconds,
    startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}

export async function listVoiceCalls(
  userId: string,
  workspaceId: string,
  options: { limit?: number; before?: string } = {},
  sqlOverride?: Sql,
): Promise<{ calls: VoiceCallRecord[]; nextCursor: string | null }> {
  const sql = sqlOverride ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 25)));
  const before = options.before ? decodeCursor(options.before) : null;
  const rows = await sql.query<VoiceCallRow>(
    `select id, retell_call_id, from_number, to_number, status,
            consent_state, consent_recorded_at, consent_evidence_source,
            transcript, case when audio_delete_after > now() and provider_recording_expires_at > now()
                             and provider_deleted_at is null and not provider_delete_required
                             then provider_recording_url end as playable_recording_url,
            coalesce(transcript_delete_after, created_at + interval '90 days') > now() as within_retention,
            provider_recording_expires_at,
            caller_name, callback_number,
            appointment_time, appointment_time_raw, urgency, summary, duration_seconds,
            started_at, ended_at, created_at
       from voice_calls
      where workspace_id = $1
        and (
          $2::timestamptz is null
          or (created_at, id) < ($2::timestamptz, $3::text)
        )
      order by created_at desc, id desc
      limit $4`,
    [workspace.id, before?.createdAt ?? null, before?.id ?? null, limit + 1],
  );
  const hasMore = rows.length > limit;
  const recordingOrigin = getVoiceRecordingOrigin();
  const page = rows.slice(0, limit).map((row) => toCall(row, workspace.id, recordingOrigin));
  return {
    calls: page,
    nextCursor:
      hasMore && page.at(-1)
        ? encodeCursor(page.at(-1)!.createdAt, page.at(-1)!.id)
        : null,
  };
}

// Serve short-lived recordings only through the same authenticated workspace
// boundary as the log. The browser never receives a transferable provider URL.
export async function readVoiceRecording(
  userId: string,
  workspaceId: string,
  callId: string,
  { range, sql: sqlOverride, fetchMedia = fetch }: {
    range?: string | null;
    sql?: Sql;
    fetchMedia?: typeof fetch;
  } = {},
): Promise<Response> {
  const sql = sqlOverride ?? (await getSql());
  const workspace = await requireSoloVoiceWorkspace(userId, workspaceId, sql);
  const rows = await sql.query<{ provider_recording_url: string }>(
    `select provider_recording_url from voice_calls
      where id = $1 and workspace_id = $2 and consent_state = 'accepted'
        and provider_recording_url is not null and provider_recording_expires_at > now()
        and audio_delete_after > now()
        and provider_deleted_at is null and not provider_delete_required
        and coalesce(transcript_delete_after, created_at + interval '90 days') > now()`,
    [callId, workspace.id],
  );
  const headers = new Headers({ "cache-control": "private, no-store", "x-content-type-options": "nosniff" });
  const unavailable = () => new Response(null, { status: 404, headers });
  const url = trustedRecordingUrl(rows[0]?.provider_recording_url ?? null, getVoiceRecordingOrigin());
  if (!url) return unavailable();
  try {
    const upstreamHeaders = new Headers({ "accept-encoding": "identity" });
    // Forward a single byte range for native audio playback and seeking.
    if (range && /^bytes=(?:\d+-\d*|-\d+)$/i.test(range)) upstreamHeaders.set("range", range);
    const audio = await fetchMedia(url, { headers: upstreamHeaders, redirect: "error", cache: "no-store" });
    if (audio.status === 416) {
      await audio.body?.cancel();
      const contentRange = audio.headers.get("content-range");
      if (contentRange) headers.set("content-range", contentRange);
      return new Response(null, { status: 416, headers });
    }
    const mediaType = audio.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (!audio.ok || !audio.body ||
        (mediaType && !mediaType.startsWith("audio/") && mediaType !== "application/octet-stream")) {
      await audio.body?.cancel();
      return unavailable();
    }
    headers.set("content-type", mediaType?.startsWith("audio/") ? mediaType : "audio/wav");
    for (const name of ["accept-ranges", "content-range", "content-length"]) {
      const value = audio.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(audio.body, { status: audio.status, headers });
  } catch {
    return unavailable();
  }
}
