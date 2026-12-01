'use strict';
const row = (sessionId, id, role, content, timestamp) => ({
  id,
  session_id: sessionId,
  role,
  content,
  timestamp,
  tool_calls: null,
  tool_name: null,
  finish_reason: role === 'assistant' ? 'stop' : null,
  display_kind: null,
});

function replaceRows(session, rows, { touchMeta = false } = {}) {
  session.rows.splice(0, session.rows.length, ...rows);
  if (!touchMeta) return;
  session.meta.message_count = rows.length;
  if (!rows.length) return;
  session.meta.started_at = Math.min(Number(session.meta.started_at) || Infinity, Number(rows[0].timestamp) || Infinity);
  session.meta.last_active = Number(rows[rows.length - 1].timestamp) || session.meta.last_active;
  session.meta.preview = typeof rows[rows.length - 1].content === 'string' ? rows[rows.length - 1].content.slice(0, 200) : session.meta.preview;
}

function addTelegramCandidate(mock, {
  id = 'telegram_other002',
  title = 'tg other',
  preview = 'other telegram choice',
  timestamp = 1500,
  startedAt,
  lastActive,
} = {}) {
  const first = mock.sessions.get('telegram_e3455601');
  if (!first) throw new Error('The mock has no Telegram session to copy.');
  if (mock.sessions.has(id)) return mock.sessions.get(id);
  const meta = {
    ...first.meta,
    id,
    title,
    message_count: 1,
    started_at: startedAt ?? first.meta.started_at - 40,
    last_active: lastActive ?? first.meta.last_active - 40,
    preview,
  };
  const session = { meta, rows: [row(id, 21, 'user', preview, timestamp)] };
  mock.sessions.set(id, session);
  return session;
}

function seedUnifiedShotMock(mock, now = Date.now() / 1000) {
  const telegram = mock.sessions.get('telegram_e3455601');
  const botChat = mock.sessions.get('local-0b07c4a7');
  if (!telegram || !botChat) throw new Error('The mock is missing the unified screenshot sessions.');
  const markdown = [
    'Here is the consolidated launch checklist.',
    '',
    '- Confirm the release build and upload the signed artifact.',
    '- Run the smoke suite against a clean profile before announcing anything.',
    '- Keep the rollback note next to the launch post so support can answer quickly.',
    '',
    '```bash',
    'npm run build',
    'npm run check',
    'npm run smoke -- --profile clean',
    '```',
    '',
    'The list is short enough for the release channel, and the commands stay copy-pasteable for whoever runs the final pass.',
  ].join('\n');
  replaceRows(telegram, [
    row(telegram.meta.id, 101, 'user', 'Can you pull the launch notes into one checklist?', now - 700),
    row(telegram.meta.id, 102, 'assistant', 'From the Telegram side, the customer asked whether rollback notes are included.', now - 625),
    row(telegram.meta.id, 103, 'user', 'Please keep it short enough to paste into the release channel.', now - 510),
    row(telegram.meta.id, 104, 'assistant', 'Telegram mirror is caught up; no owner replies are missing.', now - 440),
    row(telegram.meta.id, 105, 'user', 'Thanks, that works.', now - 372),
  ], { touchMeta: true });
  replaceRows(botChat, [
    row(botChat.meta.id, 201, 'assistant', 'I found the draft notes and the release branch. I will merge them into one checklist.', now - 662),
    row(botChat.meta.id, 202, 'user', 'Yes — include rollback, verification, and who owns each step.', now - 590),
    row(botChat.meta.id, 203, 'assistant', markdown, now - 548),
    row(botChat.meta.id, 204, 'assistant', 'I trimmed the checklist to the release-channel version and kept the detailed commands below it.', now - 474),
    row(botChat.meta.id, 205, 'user', 'Great — leave the commands in place.', now - 405),
  ], { touchMeta: true });
  telegram.meta.title = 'Alan launch chat';
  addTelegramCandidate(mock, {
    title: 'Alan support chat',
    preview: 'Can you look at the rollout post?',
    timestamp: now - 500,
    startedAt: now - 900,
    lastActive: now - 500,
  });
  return { telegram, botChat };
}

module.exports = { row, replaceRows, addTelegramCandidate, seedUnifiedShotMock };
