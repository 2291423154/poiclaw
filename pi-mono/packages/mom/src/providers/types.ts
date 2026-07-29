// ============================================================================
// Unified Chat Provider Types
//
// Platform-agnostic interfaces for chat platforms (Slack, Feishu, etc.).
// Modeled after the LLM provider pattern: each platform implements ChatProvider,
// and the rest of the system only depends on these interfaces.
// ============================================================================

import type { ChannelStore } from "../store.js";

// ============================================================================
// Domain types (platform-agnostic)
// ============================================================================

export interface ChannelInfo {
	id: string;
	name: string;
}

export interface UserInfo {
	id: string;
	userName: string;
	displayName: string;
}

// ============================================================================
// Incoming event (replaces SlackEvent)
// ============================================================================

export interface ChatAttachment {
	/** Original filename from uploader */
	name: string;
	/** Path relative to working dir (e.g., "C12345/attachments/1732531234567_file.png") */
	local: string;
}

export function toChatAttachment(a: { original: string; local: string }): ChatAttachment {
	return { name: a.original, local: a.local };
}

export interface ChatEvent {
	type: "mention" | "dm" | "event";
	channelId: string;
	messageId: string; // platform message ID (Slack "ts", Feishu "message_id")
	userId: string;
	text: string; // already stripped of @mentions, ready for LLM
	/** Processed attachments with local paths */
	attachments?: ChatAttachment[];
	/** Raw platform files (for provider-internal attachment download) */
	rawFiles?: Array<{ name?: string; url_private_download?: string; url_private?: string }>;
}

// ============================================================================
// Outgoing response channel (replaces SlackContext)
// ============================================================================

export interface ChatContext {
	message: {
		text: string;
		rawText: string;
		userId: string;
		userName?: string;
		channelId: string;
		messageId: string;
		attachments: Array<{ local: string }>;
	};
	channelName?: string;
	channels: ChannelInfo[];
	users: UserInfo[];

	/** Send/append text to the main message. shouldLog=true writes to log.jsonl. */
	respond: (text: string, shouldLog?: boolean) => Promise<void>;
	/** Replace the entire main message with text. */
	replaceMessage: (text: string) => Promise<void>;
	/** Post text in the thread below the main message. */
	respondInThread: (text: string) => Promise<void>;
	/** Show/hide typing indicator. First call creates the main message. */
	setTyping: (isTyping: boolean) => Promise<void>;
	/** Upload a local file to the channel. */
	uploadFile: (filePath: string, title?: string) => Promise<void>;
	/** Set the working indicator ("...") on/off. */
	setWorking: (working: boolean) => Promise<void>;
	/** Delete the main message and all thread replies. */
	deleteMessage: () => Promise<void>;
}

// ============================================================================
// Provider metadata for system prompt
// ============================================================================

export interface ProviderInfo {
	type: "slack" | "feishu";
	maxMessageLength: number;
	formattingGuide: string; // full section explaining format rules to the LLM
	mentionSyntax: string; // how to @mention users
}

// ============================================================================
// ChatProvider — platform adapter (replaces SlackBot + MomHandler)
// ============================================================================

export interface MessageHandler {
	isRunning(channelId: string): boolean;
	handleEvent(event: ChatEvent, ctx: ChatContext): Promise<void>;
	handleStop(channelId: string): Promise<void>;
}

export interface ChatProvider {
	/** Platform identifier */
	readonly providerType: "slack" | "feishu";

	/** Start listening for messages */
	start(): Promise<void>;

	/** Stop listening and clean up */
	stop(): Promise<void>;

	/** Register the message handler (called once before start) */
	setHandler(handler: MessageHandler): void;

	/** Look up a user by platform ID */
	getUser(userId: string): UserInfo | undefined;

	/** Look up a channel by platform ID */
	getChannel(channelId: string): ChannelInfo | undefined;

	/** Get all known users */
	getAllUsers(): UserInfo[];

	/** Get all known channels */
	getAllChannels(): ChannelInfo[];

	/** Enqueue a synthetic event (for scheduled/triggered events). Returns false if queue full. */
	enqueueEvent(event: ChatEvent): boolean;

	/** Log a bot response to the channel's log.jsonl */
	logBotResponse(channelId: string, text: string, messageId: string): void;

	/** Log a user message to the channel's log.jsonl */
	logUserMessage(channelId: string, event: ChatEvent): ChatAttachment[];

	/** Platform-specific info for the system prompt */
	getProviderInfo(): ProviderInfo;
}

// ============================================================================
// Factory
// ============================================================================

export type ChatProviderConfig =
	| {
			type: "slack";
			appToken: string;
			botToken: string;
			workingDir: string;
			store: ChannelStore;
	  }
	| {
			type: "feishu";
			appId: string;
			appSecret: string;
			workingDir: string;
			store: ChannelStore;
	  };

export async function createChatProvider(config: ChatProviderConfig): Promise<ChatProvider> {
	switch (config.type) {
		case "slack": {
			const { createSlackProvider } = await import("./slack/index.js");
			return createSlackProvider(config);
		}
		case "feishu": {
			const { createFeishuProvider } = await import("./feishu/index.js");
			return createFeishuProvider(config);
		}
		default:
			throw new Error(`Unknown provider type: ${(config as any).type}`);
	}
}