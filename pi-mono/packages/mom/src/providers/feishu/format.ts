// ============================================================================
// Feishu-specific formatting constants
// ============================================================================

export const MAX_MESSAGE_LENGTH = 30720; // Feishu text content limit (30KB)
export const MAX_MAIN_LENGTH = 30000; // safety margin for main messages
export const MAX_THREAD_LENGTH = 15000; // safety margin for thread messages

export const MENTION_SYNTAX = "<at user_id=\"USERID\">name</at>";

export const FORMATTING_GUIDE = `## Feishu Message Formatting

Feishu supports rich text formatting. The system will convert your markdown-like markup automatically:

- **Bold**: wrap text in *asterisks* or <b>tags</b>
- *Italic*: wrap text in _underscores_ or <i>tags</i>
- \`Inline code\`: use backticks
- \`\`\`Code blocks\`\`\`: triple backticks for multi-line code
- Links: paste URL directly (auto-linked)

@mentions: use <at user_id="USERID">name</at> format. You'll find user IDs in the user list above.

Tips:
- Use code blocks for file contents, command output, logs
- Prefer thread replies for verbose details (tool results, thinking)
- Keep main messages concise and use threads for details`;

export const THREAD_NOTE = "\n\n_(message truncated, ask me to elaborate on specific parts)_";

// ============================================================================
// Rich text format builders (post content type)
// ============================================================================

/** Regex to detect markdown patterns in a line */
const BOLD_RE = /\*(.+?)\*/g;
const ITALIC_RE = /_(.+?)_/g;
const CODE_INLINE_RE = /`([^`]+)`/g;
const LINK_RE = /<([^|]+)\|([^>]+)>/g; // Feishu format: <url|text>
const RAW_LINK_RE = /https?:\/\/[^\s*_`<>]+/g;

/**
 * Parse a plain text line into an array of Feishu post content elements.
 * Handles: bold *text*, italic _text_, inline code `code`, links.
 */
export function parseTextToFeishuElements(line: string): Array<Record<string, unknown>> {
	if (!line) return [{ tag: "text", text: "" }];

	const elements: Array<Record<string, unknown>> = [];
	let remaining = line;

	while (remaining.length > 0) {
		// Check for bold: *text*
		const boldMatch = remaining.match(BOLD_RE);
		if (boldMatch && remaining.indexOf(boldMatch[0]) === 0) {
			elements.push({ tag: "text", style: ["bold"], text: boldMatch[0].slice(1, -1) });
			remaining = remaining.slice(boldMatch[0].length);
			continue;
		}

		// Check for italic: _text_
		const italicMatch = remaining.match(ITALIC_RE);
		if (italicMatch && remaining.indexOf(italicMatch[0]) === 0) {
			elements.push({ tag: "text", style: ["italic"], text: italicMatch[0].slice(1, -1) });
			remaining = remaining.slice(italicMatch[0].length);
			continue;
		}

		// Check for inline code: `code`
		const codeMatch = remaining.match(CODE_INLINE_RE);
		if (codeMatch && remaining.indexOf(codeMatch[0]) === 0) {
			elements.push({ tag: "code_inline", text: codeMatch[0].slice(1, -1) });
			remaining = remaining.slice(codeMatch[0].length);
			continue;
		}

		// Check for Feishu-style link: <url|text>
		const linkMatch = remaining.match(LINK_RE);
		if (linkMatch && remaining.indexOf(linkMatch[0]) === 0) {
			elements.push({ tag: "a", text: linkMatch[2], href: linkMatch[1] });
			remaining = remaining.slice(linkMatch[0].length);
			continue;
		}

		// Check for raw URL
		const rawLinkMatch = remaining.match(RAW_LINK_RE);
		if (rawLinkMatch && remaining.indexOf(rawLinkMatch[0]) === 0) {
			elements.push({ tag: "a", text: rawLinkMatch[0], href: rawLinkMatch[0] });
			remaining = remaining.slice(rawLinkMatch[0].length);
			continue;
		}

		// Plain text — consume one character at a time (don't eat past markup)
		const nextSpecial = remaining.search(/[*_`<\n]|https?:\/\//);
		if (nextSpecial === 0) {
			// It's a literal character that looks like markup but isn't matched
			elements.push({ tag: "text", text: remaining[0] });
			remaining = remaining.slice(1);
		} else if (nextSpecial > 0) {
			elements.push({ tag: "text", text: remaining.slice(0, nextSpecial) });
			remaining = remaining.slice(nextSpecial);
		} else {
			elements.push({ tag: "text", text: remaining });
			remaining = "";
		}
	}

	return elements;
}

/**
 * Build a Feishu "post" (rich text) content JSON string from plain text.
 * Detects code blocks (```...```) and renders them as <pre> blocks.
 */
export function buildRichTextContent(text: string): string {
	const lines = text.split("\n");
	const paragraphs: Array<Array<Record<string, unknown>>> = [];
	let inCodeBlock = false;
	let codeBuffer: string[] = [];

	for (const line of lines) {
		if (line.trimStart().startsWith("```")) {
			if (inCodeBlock) {
				// End code block
				paragraphs.push([{ tag: "pre", text: codeBuffer.join("\n") }]);
				codeBuffer = [];
				inCodeBlock = false;
			} else {
				inCodeBlock = true;
				codeBuffer = [];
			}
			continue;
		}

		if (inCodeBlock) {
			codeBuffer.push(line);
			continue;
		}

		// Regular line — parse inline formatting
		if (line.trim() === "") {
			paragraphs.push([{ tag: "text", text: "" }]); // blank line
		} else {
			paragraphs.push(parseTextToFeishuElements(line));
		}
	}

	// Close unclosed code block
	if (inCodeBlock && codeBuffer.length > 0) {
		paragraphs.push([{ tag: "pre", text: codeBuffer.join("\n") }]);
	}

	return JSON.stringify({
		zh_cn: {
			title: "",
			content: paragraphs,
		},
	});
}