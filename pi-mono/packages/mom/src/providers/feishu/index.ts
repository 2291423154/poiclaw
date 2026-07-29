// ============================================================================
// FeishuChatProvider — Feishu implementation of ChatProvider
// SDK: @larksuiteoapi/node-sdk
// WebSocket: uses EventDispatcher.register() + WSClient constructor callbacks
// ============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { basename, join, extname } from "path";
import * as log from "../../log.js";
import type { ChannelStore } from "../../store.js";
import type { ChatAttachment, ChatContext, ChatEvent, ChatProvider, ChannelInfo, MessageHandler, ProviderInfo, UserInfo } from "../types.js";
import { toChatAttachment } from "../types.js";
import { FORMATTING_GUIDE, MAX_MAIN_LENGTH, MAX_MESSAGE_LENGTH, MENTION_SYNTAX, buildRichTextContent } from "./format.js";

// ===== Types (simplified — use any for SDK since real API differs) =====

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".tiff", ".ico"]);
function isImageFile(filePath: string): boolean { return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase()); }

// ===== Per-channel queue =====

type QueuedWork = () => Promise<void>;
class ChannelQueue {
	private queue: QueuedWork[] = [];
	private processing = false;
	enqueue(work: QueuedWork): void { this.queue.push(work); this.processNext(); }
	size(): number { return this.queue.length; }
	private async processNext(): Promise<void> {
		if (this.processing || this.queue.length === 0) return;
		this.processing = true;
		const work = this.queue.shift()!;
		try { await work(); } catch (err) { log.logWarning("Feishu queue error", err instanceof Error ? err.message : String(err)); }
		this.processing = false;
		this.processNext();
	}
}

// ===== FeishuChatContext =====

class FeishuChatContext implements ChatContext {
	message: { text: string; rawText: string; userId: string; userName?: string; channelId: string; messageId: string; attachments: Array<{local: string}>; };
	channelName?: string;
	channels: ChannelInfo[];
	users: UserInfo[];
	private provider: FeishuChatProvider;
	private eventFilename?: string;
	private msgId: string | null = null;
	private threadMsgIds: string[] = [];
	private accumulatedText = "";
	private isWorking = true;
	private workingIndicator = " ...";
	private updatePromise = Promise.resolve();

	constructor(event: ChatEvent, provider: FeishuChatProvider, isEvent?: boolean) {
		this.provider = provider;
		const user = provider.getUser(event.userId);
		this.eventFilename = isEvent ? event.text.match(/^\[EVENT:([^:]+):/)?.[1] : undefined;
		this.message = { text: event.text, rawText: event.text, userId: event.userId, userName: user?.userName, channelId: event.channelId, messageId: event.messageId, attachments: (event.attachments || []).map(a => ({ local: a.local })) };
		this.channelName = provider.getChannel(event.channelId)?.name;
		this.channels = provider.getAllChannels();
		this.users = provider.getAllUsers();
	}

	private truncMsg(s: string): string { return s.length > MAX_MAIN_LENGTH ? s.substring(0, MAX_MAIN_LENGTH - 100) + "\n\n_(message truncated)_" : s; }

	async respond(text: string, shouldLog = true): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				this.accumulatedText = this.accumulatedText ? `${this.accumulatedText}\n${text}` : text;
				this.accumulatedText = this.truncMsg(this.accumulatedText);
				const d = this.isWorking ? this.accumulatedText + this.workingIndicator : this.accumulatedText;
				this.msgId = this.msgId ? await this.provider.replyRich(this.message.channelId, this.msgId, d) : await this.provider.sendRich(this.message.channelId, d);
				if (shouldLog && this.msgId) this.provider.logBotResponse(this.message.channelId, text, this.msgId);
			} catch (err) { log.logWarning("Feishu respond error", err instanceof Error ? err.message : String(err)); }
		});
		await this.updatePromise;
	}

	async replaceMessage(text: string): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				this.accumulatedText = this.truncMsg(text);
				this.msgId = this.msgId ? await this.provider.replyRich(this.message.channelId, this.msgId, this.accumulatedText) : await this.provider.sendRich(this.message.channelId, this.accumulatedText);
			} catch (err) { log.logWarning("Feishu replaceMessage error", err instanceof Error ? err.message : String(err)); }
		});
		await this.updatePromise;
	}

	async respondInThread(text: string): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				if (this.msgId) {
					let tt = text; if (tt.length > 15000) tt = tt.substring(0, 14950) + "\n\n_(truncated)_";
					const rid = await this.provider.replyRich(this.message.channelId, this.msgId, tt);
					this.threadMsgIds.push(rid);
				}
			} catch (err) { log.logWarning("Feishu respondInThread error", err instanceof Error ? err.message : String(err)); }
		});
		await this.updatePromise;
	}

	async setTyping(isTyping: boolean): Promise<void> {
		if (isTyping && !this.msgId) {
			this.updatePromise = this.updatePromise.then(async () => {
				try {
					if (!this.msgId) {
						this.accumulatedText = this.eventFilename ? `_Starting event: ${this.eventFilename}_` : "_Thinking_";
						this.msgId = await this.provider.sendRich(this.message.channelId, this.accumulatedText + this.workingIndicator);
					}
				} catch (err) { log.logWarning("Feishu setTyping error", err instanceof Error ? err.message : String(err)); }
			});
			await this.updatePromise;
		}
	}

	async uploadFile(filePath: string, title?: string): Promise<void> { await this.provider.uploadFile(this.message.channelId, filePath, title); }

	async setWorking(working: boolean): Promise<void> {
		this.updatePromise = this.updatePromise.then(async () => {
			try {
				this.isWorking = working;
				if (this.msgId) this.msgId = await this.provider.replyRich(this.message.channelId, this.msgId, this.isWorking ? this.accumulatedText + this.workingIndicator : this.accumulatedText);
			} catch (err) { log.logWarning("Feishu setWorking error", err instanceof Error ? err.message : String(err)); }
		});
		await this.updatePromise;
	}

	async deleteMessage(): Promise<void> { this.updatePromise = this.updatePromise.then(async () => { this.threadMsgIds.length = 0; this.msgId = null; }); await this.updatePromise; }
	async waitForPending(): Promise<void> { await this.updatePromise; }
}

// ===== FeishuChatProvider =====

export class FeishuChatProvider implements ChatProvider {
	readonly providerType = "feishu" as const;
	private appId: string;
	private appSecret: string;
	private workingDir: string;
	private store: ChannelStore;
	private handler: MessageHandler | null = null;

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private client: any = null;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private wsClient: any = null;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private eventDispatcher: any = null;

	private users = new Map<string, UserInfo>();
	private channels = new Map<string, ChannelInfo>();
	private queues = new Map<string, ChannelQueue>();

	// WebSocket reconnect
	private wsStopped = false;
	private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private wsReconnectAttempts = 0;

	constructor(config: { appId: string; appSecret: string; workingDir: string; store: ChannelStore }) {
		this.appId = config.appId; this.appSecret = config.appSecret; this.workingDir = config.workingDir; this.store = config.store;
	}

	setHandler(handler: MessageHandler): void { this.handler = handler; }
	getUser(userId: string): UserInfo | undefined { return this.users.get(userId); }
	getChannel(channelId: string): ChannelInfo | undefined { return this.channels.get(channelId); }
	getAllUsers(): UserInfo[] { return Array.from(this.users.values()); }
	getAllChannels(): ChannelInfo[] { return Array.from(this.channels.values()); }
	getProviderInfo(): ProviderInfo { return { type: "feishu", maxMessageLength: MAX_MESSAGE_LENGTH, formattingGuide: FORMATTING_GUIDE, mentionSyntax: MENTION_SYNTAX }; }

	// ===== Lifecycle =====

	async start(): Promise<void> {
		log.logInfo("Starting Feishu provider...");
		try {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const sdk: any = await import("@larksuiteoapi/node-sdk");
			this.client = new sdk.Client({ appId: this.appId, appSecret: this.appSecret, appType: 0 });
			await this.fetchUsers();
			await this.fetchChannels();
			log.logInfo(`Loaded ${this.channels.size} chats, ${this.users.size} users`);
			this.connectWS(sdk);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes("Cannot find module")) log.logWarning("Feishu SDK not installed. npm install @larksuiteoapi/node-sdk");
			else log.logWarning("Failed to init Feishu provider", msg);
		}
	}

	async stop(): Promise<void> { log.logInfo("Stopping Feishu provider..."); this.wsStopped = true; this.cancelReconnect(); }

	// ===== WebSocket =====

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private connectWS(sdk: any): void {
		this.wsStopped = false;
		this.wsReconnectAttempts = 0;
		try {
			this.eventDispatcher = new sdk.EventDispatcher({});
			this.eventDispatcher.register({
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				"im.message.receive_v1": (data: any) => {
					try { this.handleWSMessage(data); } catch (err) { log.logWarning("WS msg err", err instanceof Error ? err.message : String(err)); }
				},
			});

			this.wsClient = new sdk.WSClient({
				appId: this.appId,
				appSecret: this.appSecret,
				onReady: () => { this.wsReconnectAttempts = 0; log.logInfo("Feishu WS connected"); },
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				onError: (e: any) => { log.logWarning("Feishu WS error", e?.message || String(e)); if (!this.wsStopped) this.scheduleReconnect(); },
				onReconnecting: () => { log.logInfo("Feishu WS reconnecting..."); },
			});

			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			this.wsClient.start({ eventDispatcher: this.eventDispatcher }).catch((e: any) => { log.logWarning("WS start failed", e?.message); this.scheduleReconnect(); });
		} catch (err) { log.logWarning("WS create failed", err instanceof Error ? err.message : String(err)); this.scheduleReconnect(); }
	}

	private scheduleReconnect(): void {
		if (this.wsStopped) return;
		this.cancelReconnect();
		this.wsReconnectAttempts++;
		const delay = Math.min(5000 * Math.pow(2, this.wsReconnectAttempts - 1), 60000);
		log.logInfo(`WS reconnect in ${Math.round(delay/1000)}s (attempt ${this.wsReconnectAttempts})`);
		this.wsReconnectTimer = setTimeout(() => { this.wsReconnectTimer = null; log.logInfo("Reconnecting WS..."); import("@larksuiteoapi/node-sdk").then((s: any) => this.connectWS(s)); }, delay);
	}

	private cancelReconnect(): void { if (this.wsReconnectTimer) { clearTimeout(this.wsReconnectTimer); this.wsReconnectTimer = null; } }

	// ===== Send messages =====

	// All API calls use SDK v1 convention:
	//   params = query string  (receive_id_type)
	//   data   = request body  (receive_id, msg_type, content)
	//   path   = URL path vars (message_id for reply)

	async sendRich(chatId: string, text: string): Promise<string> {
		if (!this.client) throw new Error("Feishu SDK not initialized");
		const content = buildRichTextContent(text);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resp: any = await this.client.im.message.create({
			params: { receive_id_type: "chat_id" },
			data: { receive_id: chatId, msg_type: "post", content },
		});
		return resp?.data?.message_id || "";
	}

	async replyRich(_chatId: string, rootMessageId: string, text: string): Promise<string> {
		if (!this.client) throw new Error("Feishu SDK not initialized");
		const content = buildRichTextContent(text);
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resp: any = await this.client.im.message.reply({
			path: { message_id: rootMessageId },
			data: { msg_type: "post", content },
		});
		return resp?.data?.message_id || "";
	}

	async sendText(chatId: string, text: string): Promise<string> {
		if (!this.client) throw new Error("Feishu SDK not initialized");
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const resp: any = await this.client.im.message.create({
			params: { receive_id_type: "chat_id" },
			data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
		});
		return resp?.data?.message_id || "";
	}

	// ===== File / image upload =====

	async uploadFile(channel: string, filePath: string, title?: string): Promise<void> {
		if (!this.client) throw new Error("Feishu SDK not initialized");
		const buf = readFileSync(filePath);
		if (isImageFile(filePath)) await this.uploadImage(channel, buf);
		else await this.uploadFileRaw(channel, buf, title || basename(filePath));
	}

	private async uploadImage(channel: string, imageBuffer: Buffer): Promise<void> {
		if (!this.client) return;
		try {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const up: any = await this.client.im.image.create({
				data: { image_type: "message", image: imageBuffer },
			});
			if (!up?.data?.image_key) throw new Error("image upload failed");
			await this.client.im.message.create({
				params: { receive_id_type: "chat_id" },
				data: { receive_id: channel, msg_type: "image", content: JSON.stringify({ image_key: up.data.image_key }) },
			});
		} catch (err) { log.logWarning("Feishu image error", err instanceof Error ? err.message : String(err)); }
	}

	private async uploadFileRaw(channel: string, buf: Buffer, name: string): Promise<void> {
		if (!this.client) return;
		try {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const up: any = await this.client.im.file.create({
				data: { file_type: "stream", file_name: name, file: buf },
			});
			if (!up?.data?.file_key) throw new Error("file upload failed");
			await this.client.im.message.create({
				params: { receive_id_type: "chat_id" },
				data: { receive_id: channel, msg_type: "file", content: JSON.stringify({ file_key: up.data.file_key }) },
			});
		} catch (err) { log.logWarning("Feishu file error", err instanceof Error ? err.message : String(err)); }
	}

	// ===== Logging =====

	logToFile(channel: string, entry: object): void { const dir = join(this.workingDir, channel); if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`); }
	logBotResponse(channel: string, text: string, messageId: string): void { this.logToFile(channel, { date: new Date().toISOString(), messageId, user: "bot", text, attachments: [], isBot: true }); }

	logUserMessage(channelId: string, event: ChatEvent): ChatAttachment[] {
		const user = this.users.get(event.userId);
		const raw = event.rawFiles ? this.store.processAttachments(channelId, event.rawFiles, event.messageId) : [];
		const attachments = raw.map(toChatAttachment);
		this.logToFile(channelId, { date: new Date().toISOString(), messageId: event.messageId, user: event.userId, userName: user?.userName, displayName: user?.displayName, text: event.text, attachments, isBot: false });
		return attachments;
	}

	// ===== Events =====

	enqueueEvent(event: ChatEvent): boolean {
		const q = this.getQueue(event.channelId);
		if (q.size() >= 5) { log.logWarning(`Event queue full ${event.channelId}`); return false; }
		log.logInfo(`Enqueue event ${event.channelId}: ${event.text.substring(0, 50)}`);
		q.enqueue(() => { if (!this.handler) return Promise.resolve(); return this.handler.handleEvent(event, this.createChatContext(event, true)); });
		return true;
	}

	createChatContext(event: ChatEvent, isEvent?: boolean): FeishuChatContext { return new FeishuChatContext(event, this, isEvent); }

	// ===== Private helpers =====

	private getQueue(channelId: string): ChannelQueue { let q = this.queues.get(channelId); if (!q) { q = new ChannelQueue(); this.queues.set(channelId, q); } return q; }

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	private handleWSMessage(data: any): void {
		log.logInfo(`[DEBUG] WS message received, msgType: ${JSON.stringify(data)?.substring(0, 200)}`);
		if (!this.handler) { log.logInfo("[DEBUG] No handler set, ignoring"); return; }
		// Feishu WS sends flat event structure: { schema, event_id, event_type, message, sender }
		// (NOT wrapped in { header, event } — that's the HTTP callback format)
		const message = data.message || {};
		const sender = data.sender || {};
		const senderId = sender.sender_id?.open_id || sender.sender_id?.user_id;
		if (!senderId) { log.logInfo("[DEBUG] No senderId, ignoring"); return; }

		let text = "";
		const msgType = message.message_type || message.msg_type || "text";
		let rawContent = message.content || "";
		if (typeof rawContent === "string") { try { rawContent = JSON.parse(rawContent); } catch { /* not JSON */ } }
		if (msgType === "text") text = (rawContent && typeof rawContent === "object") ? (rawContent as Record<string,string>).text || "" : String(rawContent||"");
		else if (msgType === "post") text = (rawContent && typeof rawContent === "object") ? extractPostText(rawContent as Record<string,unknown>) : "";
		else text = `[${msgType} message]`;

		const chatId = message.chat_id || "";
		const messageId = message.message_id || data.event_id || "";
		const chatType = message.chat_type || "p2p";
		log.logInfo(`[DEBUG] Parsed: senderId=${senderId}, chatId=${chatId}, chatType=${chatType}, msgType=${msgType}, text="${text.substring(0,100)}"`);

		const chatEvent: ChatEvent = { type: chatType === "group" ? "mention" : "dm", channelId: chatId, messageId, userId: senderId, text, rawFiles: [] };
		chatEvent.attachments = this.logUserMessage(chatId, chatEvent);
		this.handleIncoming(chatEvent);
	}

	private handleIncoming(event: ChatEvent): void {
		log.logInfo(`[DEBUG] handleIncoming: type=${event.type}, text="${event.text.substring(0,80)}", channelId=${event.channelId}`);
		if (!this.handler) { log.logInfo("[DEBUG] No handler, returning"); return; }
		if (event.text.toLowerCase().trim() === "stop") {
			log.logInfo("[DEBUG] Handling stop command");
			if (this.handler.isRunning(event.channelId)) this.handler.handleStop(event.channelId);
			else this.sendText(event.channelId, "_Nothing running_");
			return;
		}
		if (this.handler.isRunning(event.channelId)) {
			log.logInfo("[DEBUG] Already running, sending busy message");
			this.sendText(event.channelId, "_Already working. Say `stop` to cancel._");
		} else {
			log.logInfo("[DEBUG] Enqueuing message for processing");
			this.getQueue(event.channelId).enqueue(() => { if (!this.handler) return Promise.resolve(); return this.handler.handleEvent(event, this.createChatContext(event)); });
		}
	}

	private async fetchUsers(): Promise<void> {
		if (!this.client) return;
		try {
			let pt: string | undefined;
			do {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const resp: any = await this.client.contact.user.list({ params: { page_size: 100, page_token: pt, department_id_type: "open_department_id" } });
				const d = resp?.data as { items?: Array<{open_id?:string;user_id?:string;name?:string;en_name?:string}>; has_more?:boolean; page_token?:string } | undefined;
				for (const u of d?.items || []) { const id = u.open_id || u.user_id; if (id) this.users.set(id, { id, userName: u.name || u.en_name || id, displayName: u.name || u.en_name || id }); }
				pt = d?.has_more ? d.page_token : undefined;
			} while (pt);
		} catch (err) { log.logWarning("Failed to fetch Feishu users", String(err)); }
	}

	private async fetchChannels(): Promise<void> {
		if (!this.client) return;
		try {
			let pt: string | undefined;
			do {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				const resp: any = await this.client.im.chat.list({ params: { page_size: 100, page_token: pt } });
				const d = resp?.data as { items?: Array<{chat_id?:string;name?:string}>; has_more?:boolean; page_token?:string } | undefined;
				for (const c of d?.items || []) { if (c.chat_id) this.channels.set(c.chat_id, { id: c.chat_id, name: c.name || c.chat_id }); }
				pt = d?.has_more ? d.page_token : undefined;
			} while (pt);
		} catch (err) { log.logWarning("Failed to fetch Feishu chats", String(err)); }
	}
}

// ===== Helpers =====

function extractPostText(content: Record<string,unknown>): string {
	try {
		const zh = (content?.zh_cn || content) as { content?: Array<Array<{tag:string;text?:string}>> };
		return (zh?.content||[]).map(p => p.map(e => e?.text||"").join("")).join("\n");
	} catch { return ""; }
}

// ===== Factory =====

export function createFeishuProvider(config: { appId: string; appSecret: string; workingDir: string; store: ChannelStore }): FeishuChatProvider { return new FeishuChatProvider(config); }