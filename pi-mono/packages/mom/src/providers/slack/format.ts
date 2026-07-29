// ============================================================================
// Slack-specific formatting constants
// ============================================================================

export const MAX_MESSAGE_LENGTH = 40000; // Slack API limit, we use 35K for safety in context
export const MAX_MAIN_LENGTH = 35000; // safety margin for main messages
export const MAX_THREAD_LENGTH = 20000; // safety margin for thread messages

export const MENTION_SYNTAX = "<@username>";

export const FORMATTING_GUIDE = `## Slack Formatting (mrkdwn, NOT Markdown)
Bold: *text*, Italic: _text_, Code: \`code\`, Block: \`\`\`code\`\`\`, Links: <url|text>
Do NOT use **double asterisks** or [markdown](links).`;

export const THREAD_NOTE = "\n\n_(message truncated, ask me to elaborate on specific parts)_";