import { generateId, randomTokenHex, sha256Hex } from '../utils/crypto.js';
import { parseCookies } from '../utils/http.js';

export const SESSION_COOKIE_NAME = 'dp_session';

export function extractSessionToken(request) {
  const headerToken = request.headers.get('x-dp-session');
  if (headerToken && headerToken.trim()) return headerToken.trim();

  const auth = request.headers.get('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }

  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[SESSION_COOKIE_NAME] || null;
}

export async function createChatSession(db, env) {
  const id = generateId('sess');
  const rawToken = randomTokenHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const expiryHours = Math.max(1, Number(env.SESSION_EXPIRY_HOURS || 72));

  await db
    .prepare(
      `INSERT INTO dpb_chat_sessions (id, token_hash, status, booking_stage, draft_json, expires_at)
       VALUES (?, ?, 'active', 'browsing', '{}', datetime('now', ?))`
    )
    .bind(id, tokenHash, `+${expiryHours} hours`)
    .run();

  const row = await db
    .prepare(
      `SELECT id, status, booking_stage, draft_json, reservation_id, created_at, last_activity_at, expires_at
       FROM dpb_chat_sessions WHERE id = ?`
    )
    .bind(id)
    .first();

  return {
    token: rawToken,
    session: formatSession(row),
  };
}

export async function getSessionByToken(db, rawToken, env = {}) {
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare(
      `SELECT id, status, booking_stage, draft_json, reservation_id, created_at, last_activity_at, expires_at
       FROM dpb_chat_sessions
       WHERE token_hash = ?
         AND status = 'active'
         AND expires_at > datetime('now')`
    )
    .bind(tokenHash)
    .first();

  if (!row) return null;

  const expiryHours = Math.max(1, Number(env.SESSION_EXPIRY_HOURS || 72));
  await db
    .prepare(
      `UPDATE dpb_chat_sessions
       SET last_activity_at = datetime('now'),
           expires_at = datetime('now', ?)
       WHERE id = ?`
    )
    .bind(`+${expiryHours} hours`, row.id)
    .run();

  return formatSession(row);
}

export async function getSessionMessages(db, sessionId) {
  const result = await db
    .prepare(
      `SELECT id, session_id, sender, content, metadata_json, created_at
       FROM dpb_chat_messages
       WHERE session_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .bind(sessionId)
    .all();

  return (result.results || []).map((m) => {
    let metadata = {};
    try {
      metadata = m.metadata_json ? JSON.parse(m.metadata_json) : {};
    } catch {
      metadata = {};
    }
    return {
      id: m.id,
      sender: m.sender,
      content: m.content,
      metadata,
      createdAt: m.created_at,
    };
  });
}

export async function appendChatMessage(db, sessionId, sender, content, metadata = {}) {
  const id = generateId('msg');
  await db
    .prepare(
      `INSERT INTO dpb_chat_messages (id, session_id, sender, content, metadata_json)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(id, sessionId, sender, content, JSON.stringify(metadata || {}))
    .run();

  return { id, sessionId, sender, content, metadata };
}

export async function updateSessionDraft(db, sessionId, draftPatch = {}, bookingStage = null, reservationId = undefined) {
  const existing = await db
    .prepare('SELECT draft_json, booking_stage, reservation_id FROM dpb_chat_sessions WHERE id = ?')
    .bind(sessionId)
    .first();
  if (!existing) return null;

  let currentDraft = {};
  try {
    currentDraft = existing.draft_json ? JSON.parse(existing.draft_json) : {};
  } catch {
    currentDraft = {};
  }

  const mergedDraft = { ...currentDraft };
  for (const [k, v] of Object.entries(draftPatch || {})) {
    if (v !== undefined && v !== null && v !== '') {
      mergedDraft[k] = v;
    }
  }

  const nextStage = bookingStage || existing.booking_stage;
  const nextResId = reservationId === undefined ? existing.reservation_id : reservationId;

  await db
    .prepare(
      `UPDATE dpb_chat_sessions
       SET draft_json = ?, booking_stage = ?, reservation_id = ?, last_activity_at = datetime('now')
       WHERE id = ?`
    )
    .bind(JSON.stringify(mergedDraft), nextStage, nextResId, sessionId)
    .run();

  return { draft: mergedDraft, bookingStage: nextStage, reservationId: nextResId };
}

export async function expireStaleSessions(db) {
  const res = await db
    .prepare(
      `UPDATE dpb_chat_sessions
       SET status = 'expired'
       WHERE status = 'active' AND expires_at <= datetime('now')`
    )
    .run();
  return res.meta?.changes || 0;
}

export async function purgeOldExpiredSessions(db) {
  // Retention policy: remove expired chat sessions older than 30 days.
  // Reservations & payments have ON DELETE SET NULL on session_id and are never deleted.
  const res = await db
    .prepare(
      `DELETE FROM dpb_chat_sessions
       WHERE status = 'expired'
         AND expires_at <= datetime('now', '-30 days')`
    )
    .run();
  return res.meta?.changes || 0;
}

function formatSession(row) {
  if (!row) return null;
  let draft = {};
  try {
    draft = row.draft_json ? JSON.parse(row.draft_json) : {};
  } catch {
    draft = {};
  }
  return {
    id: row.id,
    status: row.status,
    bookingStage: row.booking_stage,
    draft,
    reservationId: row.reservation_id || null,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    expiresAt: row.expires_at,
  };
}
