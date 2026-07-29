// ============================================================================
// SlackChatProvider — Slack implementation of ChatProvider
//
// Extracted from the original slack.ts. All Slack SDK specifics live here.
// The rest of the system only sees ChatProvider/ChatEvent/ChatContext.
// ============================================================================

import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join } from "path";
import * as log from "../../log.js";
import {
	FORMATTING_GUIDE,
	MAX_MAIN_LENGTH,
	MAX_MESSAGE_LENGTH,
	MAX_THREAD_LENGTH,
	MENTION_SYNTAX,
	THREAD_NOTE,
} from "./format.js";
import type {
	ChannelStore,
} from "../../store.js";
import type {
	ChatAttachment,
	ChatContext,
	ChatEvent,
	ChatProvider,
	ChannelInfo,
	MessageHandler,
	ProviderInfo,
	UserInfo,
} from "../types.js";
import { toChatAttachment } from "../types.js";

// ============================================================================
// Internal Slack-specific types
// ============================================================================

interface SlackUser {
	id: string;
	userName: string;
	displayName: string;
}

interface SlackChannel {
	id: string;
	name: string;
}

// ============================================================================
// Per-channel queue for sequential processing
// ============================================================================

type QueuedWork = () => Promise<void>;

class ChannelQueue {
	private queue: QueuedWork[] = [];
	private processing = false;

	enqueue(work: QueuedWork): void {
		this.queue.push(work);
		this.processNext();
	}

	size(): number {
		return this.queue.length;
	}

	private async processNext(): Promise<void> {
		if (this.processing || this.queue.length === 0) return;
		this.processing = true;
		const work = this.queue.shift()!;
		try {
			await work();
		} catch (err) {
			log.logWarning("Queue error", err instanceof Error ? err.message : String(err));
		}
		this.processing = false;
		this.processNext();
	}
}

// ============================================================================
// SlackChatContext — ChatContext implementation backed by Slack API
// ============================================================================

class SlackChatContext implements ChatContext {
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

	private slack: SlackChatProvider;
	private eventFilename?: string;

	private messageTs: string | null = null;
	private threadMessageTs: string[] = [];
	private accumulatedText = "";
	private isWorking = true;
	private workingIndicator = " ...";
	private updatePromise = Promise.resolve();

	constructor(
		event: ChatEvent,
		slack: SlackChatProvider,
		isEvent?: boolean,
	) {
		this.slack = slack;
		const user = slack.getUser(event.userId);

		this.eventFilename = isEvent ? event.text.match(/^\[EVENT:([^:]+):/)?.[1] : undefined;

		this.message = {
			text: event.text,
			rawText: event.text,
			userId: event.userId,
			userName: user?.userName,
			channelId: event.channelId,
			messageId: event.messageId,
			attachments: (event.attachments || []).map((a) => ({ local: a.local })),
		};
		this.channelName = slack.getChannel(event.channelId)?.name;
		this.channels = slack.getAllChannels();
		this.users = slack.getAllUsers();
	}

	async respond(text: string, shouldLog = true): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				this.accumulatedText = this.accumulatedText ? `${this.accumulatedText}\n${text}` : text;

				// Truncate accumulated text if too long
				if (this.accumulatedText.length > MAX_MAIN_LENGTH) {
					this.accumulatedText =
						this.accumulatedText.substring(0, MAX_MAIN_LENGTH - THREAD_NOTE.length) + THREAD_NOTE;
				}

				const displayText = this.isWorking ? this.accumulatedText + this.workingIndicator : this.accumulatedText;

				if (this.messageTs) {
					await this.slack.updateMessage(this.message.channelId, this.messageTs, displayText);
				} else {
					this.messageTs = await this.slack.postMessage(this.message.channelId, displayText);
				}

				if (shouldLog && this.messageTs) {
					this.slack.logBotResponse(this.message.channelId, text, this.messageTs);
				}
			} catch (err) {
				log.logWarning("Slack respond error", err instanceof Error ? err.message : String(err));
			}
		});
		await this.updatePromise;
	}

	async replaceMessage(text: string): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				if (text.length > MAX_MAIN_LENGTH) {
					this.accumulatedText = text.substring(0, MAX_MAIN_LENGTH - THREAD_NOTE.length) + THREAD_NOTE;
				} else {
					this.accumulatedText = text;
				}

				const displayText = this.isWorking ? this.accumulatedText + this.workingIndicator : this.accumulatedText;

				if (this.messageTs) {
					await this.slack.updateMessage(this.message.channelId, this.messageTs, displayText);
				} else {
					this.messageTs = await this.slack.postMessage(this.message.channelId, displayText);
				}
			} catch (err) {
				log.logWarning("Slack replaceMessage error", err instanceof Error ? err.message : String(err));
			}
		});
		await this.updatePromise;
	}

	async respondInThread(text: string): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				if (this.messageTs) {
					let threadText = text;
					if (threadText.length > MAX_THREAD_LENGTH) {
						threadText = `${threadText.substring(0, MAX_THREAD_LENGTH - 50)}\n\n_(truncated)_`;
					}

					const ts = await this.slack.postInThread(this.message.channelId, this.messageTs, threadText);
					this.threadMessageTs.push(ts);
				}
			} catch (err) {
				log.logWarning("Slack respondInThread error", err instanceof Error ? err.message : String(err));
			}
		});
		await this.updatePromise;
	}

	async setTyping(isTyping: boolean): Promise<void> {
		if (isTyping && !this.messageTs) {
			this.updatePromise = this.updatePromise.then(async () => {
				try {
					if (!this.messageTs) {
						this.accumulatedText = this.eventFilename
							? `_Starting event: ${this.eventFilename}_`
							: "_Thinking_";
						this.messageTs = await this.slack.postMessage(
							this.message.channelId,
							this.accumulatedText + this.workingIndicator,
						);
					}
				} catch (err) {
					log.logWarning("Slack setTyping error", err instanceof Error ? err.message : String(err));
				}
			});
			await this.updatePromise;
		}
	}

	async uploadFile(filePath: string, title?: string): Promise<void> {
		await this.slack.uploadFile(this.message.channelId, filePath, title);
	}

	async setWorking(working: boolean): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				this.isWorking = working;
				if (this.messageTs) {
					const displayText = this.isWorking
						? this.accumulatedText + this.workingIndicator
						: this.accumulatedText;
					await this.slack.updateMessage(this.message.channelId, this.messageTs, displayText);
				}
			} catch (err) {
				log.logWarning("Slack setWorking error", err instanceof Error ? err.message : String(err));
			}
		});
		await this.updatePromise;
	}

	async deleteMessage(): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			// Delete thread messages first (in reverse order)
			for (let i = this.threadMessageTs.length - 1; i >= 0; i--) {
				try {
					await this.slack.deleteMessage(this.message.channelId, this.threadMessageTs[i]);
				} catch {
					// Ignore errors deleting thread messages
				}
			}
			this.threadMessageTs.length = 0;
			// Then delete main message
			if (this.messageTs) {
				await this.slack.deleteMessage(this.message.channelId, this.messageTs);
				this.messageTs = null;
			}
		});
		await this.updatePromise;
	}

	/** Wait for all pending message updates to complete */
	async waitForPending(): Promise<void> {
		await this.updatePromise;
	}
}

// ============================================================================
// SlackChatProvider
// ============================================================================

export class SlackChatProvider implements ChatProvider {
	readonly providerType = "slack" as const;

	private socketClient: SocketModeClient;
	private webClient: WebClient;
	private handler: MessageHandler | null = null;
	private workingDir: string;
	private store: ChannelStore;
	private botUserId: string | null = null;
	private startupTs: string | null = null;

	private users = new Map<string, SlackUser>();
	private channels = new Map<string, SlackChannel>();
	private queues = new Map<string, ChannelQueue>();

	constructor(config: {
		appToken: string;
		botToken: string;
		workingDir: string;
		store: ChannelStore;
	}) {
		this.workingDir = config.workingDir;
		this.store = config.store;
		this.socketClient = new SocketModeClient({ appToken: config.appToken });
		this.webClient = new WebClient(config.botToken);
	}

	// ==========================================================================
	// ChatProvider implementation
	// ==========================================================================

	setHandler(handler: MessageHandler): void {
		this.handler = handler;
	}

	getUser(userId: string): UserInfo | undefined {
		return this.users.get(userId);
	}

	getChannel(channelId: string): ChannelInfo | undefined {
		return this.channels.get(channelId);
	}

	getAllUsers(): UserInfo[] {
		return Array.from(this.users.values());
	}

	getAllChannels(): ChannelInfo[] {
		return Array.from(this.channels.values());
	}

	async start(): Promise<void> {
		const auth = await this.webClient.auth.test();
		this.botUserId = auth.user_id as string;

		await Promise.all([this.fetchUsers(), this.fetchChannels()]);
		log.logInfo(`Loaded ${this.channels.size} channels, ${this.users.size} users`);

		await this.backfillAllChannels();

		this.setupEventHandlers();
		await this.socketClient.start();

		// Record startup time - messages older than this are just logged, not processed
		this.startupTs = (Date.now() / 1000).toFixed(6);

		log.logConnected();
	}

	async stop(): Promise<void> {
		log.logInfo("Stopping Slack provider...");
		try {
			await this.socketClient.disconnect();
		} catch {
			// Ignore disconnect errors
		}
		log.logDisconnected();
	}

	getProviderInfo(): ProviderInfo {
		return {
			type: "slack",
			maxMessageLength: MAX_MESSAGE_LENGTH,
			formattingGuide: FORMATTING_GUIDE,
			mentionSyntax: MENTION_SYNTAX,
		};
	}

	// ==========================================================================
	// Slack API wrappers (used by SlackChatContext)
	// ==========================================================================

	async postMessage(channel: string, text: string): Promise<string> {
		const result = await this.webClient.chat.postMessage({ channel, text });
		return result.ts as string;
	}

	async updateMessage(channel: string, ts: string, text: string): Promise<void> {
		await this.webClient.chat.update({ channel, ts, text });
	}

	async deleteMessage(channel: string, ts: string): Promise<void> {
		await this.webClient.chat.delete({ channel, ts });
	}

	async postInThread(channel: string, threadTs: string, text: string): Promise<string> {
		const result = await this.webClient.chat.postMessage({ channel, thread_ts: threadTs, text });
		return result.ts as string;
	}

	async uploadFile(channel: string, filePath: string, title?: string): Promise<void> {
		const fileName = title || basename(filePath);
		const fileContent = readFileSync(filePath);
		await this.webClient.files.uploadV2({
			channel_id: channel,
			file: fileContent,
			filename: fileName,
			title: fileName,
		});
	}

	// ==========================================================================
	// Logging (public — called by ChatContext and agent)
	// ==========================================================================

	logToFile(channel: string, entry: object): void {
		const dir = join(this.workingDir, channel);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`);
	}

	logBotResponse(channel: string, text: string, ts: string): void {
		this.logToFile(channel, {
			date: new Date().toISOString(),
			ts,
			user: "bot",
			text,
			attachments: [],
			isBot: true,
		});
	}

	logUserMessage(channelId: string, event: ChatEvent): ChatAttachment[] {
		const user = this.users.get(event.userId);
		const rawAttachments = event.rawFiles
			? this.store.processAttachments(channelId, event.rawFiles, event.messageId)
			: [];
		const attachments = rawAttachments.map(toChatAttachment);
		this.logToFile(channelId, {
			date: new Date(parseFloat(event.messageId) * 1000).toISOString(),
			ts: event.messageId,
			user: event.userId,
			userName: user?.userName,
			displayName: user?.displayName,
			text: event.text,
			attachments,
			isBot: false,
		});
		return attachments;
	}

	// ==========================================================================
	// Event enqueueing
	// ==========================================================================

	enqueueEvent(event: ChatEvent): boolean {
		const queue = this.getQueue(event.channelId);
		if (queue.size() >= 5) {
			log.logWarning(
				`Event queue full for ${event.channelId}, discarding: ${event.text.substring(0, 50)}`,
			);
			return false;
		}
		log.logInfo(`Enqueueing event for ${event.channelId}: ${event.text.substring(0, 50)}`);
		queue.enqueue(() => {
			if (!this.handler) return Promise.resolve();
			const ctx = this.createChatContext(event, true);
			return this.handler.handleEvent(event, ctx);
		});
		return true;
	}

	// ==========================================================================
	// ChatContext factory
	// ==========================================================================

	/** Create a ChatContext for the given event. Exposed for main.ts glue code. */
	createChatContext(event: ChatEvent, isEvent?: boolean): SlackChatContext {
		return new SlackChatContext(event, this, isEvent);
	}

	// ==========================================================================
	// Private - Event Handlers
	// ==========================================================================

	private getQueue(channelId: string): ChannelQueue {
		let queue = this.queues.get(channelId);
		if (!queue) {
			queue = new ChannelQueue();
			this.queues.set(channelId, queue);
		}
		return queue;
	}

	private setupEventHandlers(): void {
		// Channel @mentions
		this.socketClient.on("app_mention", ({ event, ack }) => {
			const e = event as {
				text: string;
				channel: string;
				user: string;
				ts: string;
				files?: Array<{ name: string; url_private_download?: string; url_private?: string }>;
			};

			// Skip DMs (handled by message event)
			if (e.channel.startsWith("D")) {
				ack();
				return;
			}

			const chatEvent: ChatEvent = {
				type: "mention",
				channelId: e.channel,
				messageId: e.ts,
				userId: e.user,
				text: e.text.replace(/<@[A-Z0-9]+>/gi, "").trim(),
				rawFiles: e.files,
			};

			// Log to log.jsonl
			chatEvent.attachments = this.logUserMessage(e.channel, chatEvent);

			// Only trigger processing for messages AFTER startup
			if (this.startupTs && e.ts < this.startupTs) {
				log.logInfo(
					`[${e.channel}] Logged old message (pre-startup), not triggering: ${chatEvent.text.substring(0, 30)}`,
				);
				ack();
				return;
			}

			this.handleIncoming(chatEvent, ack);
		});

		// All messages (for logging) + DMs (for triggering)
		this.socketClient.on("message", ({ event, ack }) => {
			const e = event as {
				text?: string;
				channel: string;
				user?: string;
				ts: string;
				channel_type?: string;
				subtype?: string;
				bot_id?: string;
				files?: Array<{ name: string; url_private_download?: string; url_private?: string }>;
			};

			// Skip bot messages, edits, etc.
			if (e.bot_id || !e.user || e.user === this.botUserId) {
				ack();
				return;
			}
			if (e.subtype !== undefined && e.subtype !== "file_share") {
				ack();
				return;
			}
			if (!e.text && (!e.files || e.files.length === 0)) {
				ack();
				return;
			}

			const isDM = e.channel_type === "im";
			const isBotMention = e.text?.includes(`<@${this.botUserId}>`);

			// Skip channel @mentions - already handled by app_mention event
			if (!isDM && isBotMention) {
				ack();
				return;
			}

			const chatEvent: ChatEvent = {
				type: isDM ? "dm" : "mention",
				channelId: e.channel,
				messageId: e.ts,
				userId: e.user,
				text: (e.text || "").replace(/<@[A-Z0-9]+>/gi, "").trim(),
				rawFiles: e.files,
			};

			// Log to log.jsonl
			chatEvent.attachments = this.logUserMessage(e.channel, chatEvent);

			// Only trigger processing for messages AFTER startup
			if (this.startupTs && e.ts < this.startupTs) {
				log.logInfo(`[${e.channel}] Skipping old message (pre-startup): ${chatEvent.text.substring(0, 30)}`);
				ack();
				return;
			}

			// Only trigger handler for DMs
			if (isDM) {
				this.handleIncoming(chatEvent, ack);
			} else {
				ack();
			}
		});
	}

	private handleIncoming(event: ChatEvent, ack: () => void): void {
		if (!this.handler) {
			ack();
			return;
		}

		// Check for stop command - execute immediately, don't queue!
		if (event.text.toLowerCase().trim() === "stop") {
			if (this.handler.isRunning(event.channelId)) {
				this.handler.handleStop(event.channelId);
			} else {
				this.postMessage(event.channelId, "_Nothing running_");
			}
			ack();
			return;
		}

		// Check if busy
		if (this.handler.isRunning(event.channelId)) {
			const busyMsg = this.providerType === "slack" ? "_Already working. Say `@mom stop` to cancel._" : "_Already working. Say `stop` to cancel._";
			this.postMessage(event.channelId, busyMsg);
		} else {
			this.getQueue(event.channelId).enqueue(() => {
				if (!this.handler) return Promise.resolve();
				const ctx = this.createChatContext(event);
				return this.handler.handleEvent(event, ctx);
			});
		}

		ack();
	}

	// ==========================================================================
	// Private - Backfill
	// ==========================================================================

	private getExistingTimestamps(channelId: string): Set<string> {
		const logPath = join(this.workingDir, channelId, "log.jsonl");
		const timestamps = new Set<string>();
		if (!existsSync(logPath)) return timestamps;

		const content = readFileSync(logPath, "utf-8");
		const lines = content.trim().split("\n").filter(Boolean);
		for (const line of lines) {
			try {
				const entry = JSON.parse(line);
				if (entry.ts) timestamps.add(entry.ts);
			} catch {
				// skip
			}
		}
		return timestamps;
	}

	private async backfillChannel(channelId: string): Promise<number> {
		const existingTs = this.getExistingTimestamps(channelId);

		let latestTs: string | undefined;
		for (const ts of existingTs) {
			if (!latestTs || parseFloat(ts) > parseFloat(latestTs)) latestTs = ts;
		}

		type Message = {
			user?: string;
			bot_id?: string;
			text?: string;
			ts?: string;
			subtype?: string;
			files?: Array<{ name: string }>;
		};
		const allMessages: Message[] = [];

		let cursor: string | undefined;
		let pageCount = 0;
		const maxPages = 3;

		do {
			const result = await this.webClient.conversations.history({
				channel: channelId,
				oldest: latestTs,
				inclusive: false,
				limit: 1000,
				cursor,
			});
			if (result.messages) {
				allMessages.push(...(result.messages as Message[]));
			}
			cursor = result.response_metadata?.next_cursor;
			pageCount++;
		} while (cursor && pageCount < maxPages);

		const relevantMessages = allMessages.filter((msg) => {
			if (!msg.ts || existingTs.has(msg.ts)) return false;
			if (msg.user === this.botUserId) return true;
			if (msg.bot_id) return false;
			if (msg.subtype !== undefined && msg.subtype !== "file_share") return false;
			if (!msg.user) return false;
			if (!msg.text && (!msg.files || msg.files.length === 0)) return false;
			return true;
		});

		relevantMessages.reverse();

		for (const msg of relevantMessages) {
			const isMomMessage = msg.user === this.botUserId;
			const user = this.users.get(msg.user!);
			const text = (msg.text || "").replace(/<@[A-Z0-9]+>/gi, "").trim();
			const attachments = msg.files ? this.store.processAttachments(channelId, msg.files, msg.ts!) : [];

			this.logToFile(channelId, {
				date: new Date(parseFloat(msg.ts!) * 1000).toISOString(),
				ts: msg.ts!,
				user: isMomMessage ? "bot" : msg.user!,
				userName: isMomMessage ? undefined : user?.userName,
				displayName: isMomMessage ? undefined : user?.displayName,
				text,
				attachments,
				isBot: isMomMessage,
			});
		}

		return relevantMessages.length;
	}

	private async backfillAllChannels(): Promise<void> {
		const startTime = Date.now();

		const channelsToBackfill: Array<[string, SlackChannel]> = [];
		for (const [channelId, channel] of this.channels) {
			const logPath = join(this.workingDir, channelId, "log.jsonl");
			if (existsSync(logPath)) {
				channelsToBackfill.push([channelId, channel]);
			}
		}

		log.logBackfillStart(channelsToBackfill.length);

		let totalMessages = 0;
		for (const [channelId, channel] of channelsToBackfill) {
			try {
				const count = await this.backfillChannel(channelId);
				if (count > 0) log.logBackfillChannel(channel.name, count);
				totalMessages += count;
			} catch (error) {
				log.logWarning(`Failed to backfill #${channel.name}`, String(error));
			}
		}

		const durationMs = Date.now() - startTime;
		log.logBackfillComplete(totalMessages, durationMs);
	}

	// ==========================================================================
	// Private - Fetch Users/Channels
	// ==========================================================================

	private async fetchUsers(): Promise<void> {
		let cursor: string | undefined;
		do {
			const result = await this.webClient.users.list({ limit: 200, cursor });
			const members = result.members as
				| Array<{ id?: string; name?: string; real_name?: string; deleted?: boolean }>
				| undefined;
			if (members) {
				for (const u of members) {
					if (u.id && u.name && !u.deleted) {
						this.users.set(u.id, { id: u.id, userName: u.name, displayName: u.real_name || u.name });
					}
				}
			}
			cursor = result.response_metadata?.next_cursor;
		} while (cursor);
	}

	private async fetchChannels(): Promise<void> {
		// Fetch public/private channels
		let cursor: string | undefined;
		do {
			const result = await this.webClient.conversations.list({
				types: "public_channel,private_channel",
				exclude_archived: true,
				limit: 200,
				cursor,
			});
			const channels = result.channels as Array<{ id?: string; name?: string; is_member?: boolean }> | undefined;
			if (channels) {
				for (const c of channels) {
					if (c.id && c.name && c.is_member) {
						this.channels.set(c.id, { id: c.id, name: c.name });
					}
				}
			}
			cursor = result.response_metadata?.next_cursor;
		} while (cursor);

		// Also fetch DM channels (IMs)
		cursor = undefined;
		do {
			const result = await this.webClient.conversations.list({
				types: "im",
				limit: 200,
				cursor,
			});
			const ims = result.channels as Array<{ id?: string; user?: string }> | undefined;
			if (ims) {
				for (const im of ims) {
					if (im.id) {
						const user = im.user ? this.users.get(im.user) : undefined;
						const name = user ? `DM:${user.userName}` : `DM:${im.id}`;
						this.channels.set(im.id, { id: im.id, name });
					}
				}
			}
			cursor = result.response_metadata?.next_cursor;
		} while (cursor);
	}
}

// ============================================================================
// Factory
// ============================================================================

export function createSlackProvider(config: {
	appToken: string;
	botToken: string;
	workingDir: string;
	store: ChannelStore;
}): SlackChatProvider {
	return new SlackChatProvider(config);
}