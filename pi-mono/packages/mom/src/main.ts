#!/usr/bin/env node

import { join, resolve } from "path";
import { type AgentRunner, getOrCreateRunner } from "./agent.js";
import { downloadChannel } from "./download.js";
import { createEventsWatcher } from "./events.js";
import * as log from "./log.js";
import { parseSandboxArg, type SandboxConfig, validateSandbox } from "./sandbox.js";
import type { ChatContext, ChatProvider, ChatProviderConfig, MessageHandler } from "./providers/types.js";
import { createChatProvider } from "./providers/types.js";
import { ChannelStore } from "./store.js";

// ============================================================================
// Config
// ============================================================================

const MOM_SLACK_APP_TOKEN = process.env.MOM_SLACK_APP_TOKEN;
const MOM_SLACK_BOT_TOKEN = process.env.MOM_SLACK_BOT_TOKEN;
const MOM_FEISHU_APP_ID = process.env.MOM_FEISHU_APP_ID;
const MOM_FEISHU_APP_SECRET = process.env.MOM_FEISHU_APP_SECRET;

interface ParsedArgs {
	workingDir?: string;
	sandbox: SandboxConfig;
	downloadChannel?: string;
	provider: "slack" | "feishu";
}

function parseArgs(): ParsedArgs {
	const args = process.argv.slice(2);
	let sandbox: SandboxConfig = { type: "host" };
	let workingDir: string | undefined;
	let downloadChannelId: string | undefined;
	let provider: "slack" | "feishu" = "slack";

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--sandbox=")) {
			sandbox = parseSandboxArg(arg.slice("--sandbox=".length));
		} else if (arg === "--sandbox") {
			sandbox = parseSandboxArg(args[++i] || "");
		} else if (arg.startsWith("--download=")) {
			downloadChannelId = arg.slice("--download=".length);
		} else if (arg === "--download") {
			downloadChannelId = args[++i];
		} else if (arg.startsWith("--provider=")) {
			const val = arg.slice("--provider=".length);
			if (val !== "slack" && val !== "feishu") {
				console.error(`Error: Invalid provider '${val}'. Use 'slack' or 'feishu'`);
				process.exit(1);
			}
			provider = val;
		} else if (arg === "--provider") {
			const val = args[++i] || "";
			if (val !== "slack" && val !== "feishu") {
				console.error(`Error: Invalid provider '${val}'. Use 'slack' or 'feishu'`);
				process.exit(1);
			}
			provider = val;
		} else if (!arg.startsWith("-")) {
			workingDir = arg;
		}
	}

	return {
		workingDir: workingDir ? resolve(workingDir) : undefined,
		sandbox,
		downloadChannel: downloadChannelId,
		provider,
	};
}

const parsedArgs = parseArgs();

// Handle --download mode
if (parsedArgs.downloadChannel) {
	if (!MOM_SLACK_BOT_TOKEN) {
		console.error("Missing env: MOM_SLACK_BOT_TOKEN");
		process.exit(1);
	}
	await downloadChannel(parsedArgs.downloadChannel, MOM_SLACK_BOT_TOKEN);
	process.exit(0);
}

// Normal bot mode - require working dir
if (!parsedArgs.workingDir) {
	console.error("Usage: mom [--provider=slack|feishu] [--sandbox=host|docker:<name>] <working-directory>");
	console.error("       mom --download <channel-id>");
	process.exit(1);
}

const { workingDir, sandbox, provider: providerType } = {
	workingDir: parsedArgs.workingDir,
	sandbox: parsedArgs.sandbox,
	provider: parsedArgs.provider,
};

// Validate provider-specific env vars
if (providerType === "slack") {
	if (!MOM_SLACK_APP_TOKEN || !MOM_SLACK_BOT_TOKEN) {
		console.error("Missing env: MOM_SLACK_APP_TOKEN, MOM_SLACK_BOT_TOKEN");
		process.exit(1);
	}
} else if (providerType === "feishu") {
	if (!MOM_FEISHU_APP_ID || !MOM_FEISHU_APP_SECRET) {
		console.error("Missing env: MOM_FEISHU_APP_ID, MOM_FEISHU_APP_SECRET");
		process.exit(1);
	}
}

await validateSandbox(sandbox);

// ============================================================================
// State (per channel)
// ============================================================================

interface ChannelState {
	running: boolean;
	runner: AgentRunner;
	store: ChannelStore;
	stopRequested: boolean;
	stopMessageId?: string;
}

const channelStates = new Map<string, ChannelState>();

function getState(channelId: string, provider: ChatProvider): ChannelState {
	let state = channelStates.get(channelId);
	if (!state) {
		const channelDir = join(workingDir, channelId);
		const runner = getOrCreateRunner(sandbox, channelId, channelDir, provider.getProviderInfo());
		const store = new ChannelStore({
			workingDir,
			botToken: MOM_SLACK_BOT_TOKEN || "",
		});
		state = {
			running: false,
			runner,
			store,
			stopRequested: false,
		};
		channelStates.set(channelId, state);
	}
	return state;
}

// ============================================================================
// Handler — platform-agnostic message handler
// ============================================================================

const handler: MessageHandler = {
	isRunning(channelId: string): boolean {
		const state = channelStates.get(channelId);
		return state?.running ?? false;
	},

	async handleStop(channelId: string): Promise<void> {
		const state = channelStates.get(channelId);
		if (state?.running) {
			state.stopRequested = true;
			state.runner.abort();
			state.stopMessageId = undefined; // provider-dependent: Slack uses message ts, Feishu uses message_id
		}
	},

	async handleEvent(event: import("./providers/types.js").ChatEvent, ctx: ChatContext): Promise<void> {
		const state = getState(event.channelId, provider);

		// Start run
		state.running = true;
		state.stopRequested = false;

		log.logInfo(`[${event.channelId}] Starting run: ${event.text.substring(0, 50)}`);

		try {
			// Run the agent with the provider-created context
			await ctx.setTyping(true);
			await ctx.setWorking(true);
			const result = await state.runner.run(ctx, state.store);
			await ctx.setWorking(false);

			if (result.stopReason === "aborted" && state.stopRequested) {
				// Provider handles the "Stopped" message in its own way
				await ctx.respondInThread("_Stopped_");
				state.stopRequested = false;
			}
		} catch (err) {
			log.logWarning(`[${event.channelId}] Run error`, err instanceof Error ? err.message : String(err));
		} finally {
			state.running = false;
		}
	},
};

// ============================================================================
// Start
// ============================================================================

log.logStartup(workingDir, sandbox.type === "host" ? "host" : `docker:${sandbox.container}`);

// Shared store for attachment downloads (also used per-channel in getState)
const sharedStore = new ChannelStore({
	workingDir,
	botToken: MOM_SLACK_BOT_TOKEN || "",
});

// Create the selected provider
const providerConfig: ChatProviderConfig =
	providerType === "slack"
		? ({
				type: "slack",
				appToken: MOM_SLACK_APP_TOKEN!,
				botToken: MOM_SLACK_BOT_TOKEN!,
				workingDir,
				store: sharedStore,
			} as const)
		: ({
				type: "feishu",
				appId: MOM_FEISHU_APP_ID!,
				appSecret: MOM_FEISHU_APP_SECRET!,
				workingDir,
				store: sharedStore,
			} as const);
const provider = await createChatProvider(providerConfig);

// Register handler and start
provider.setHandler(handler);

// Start events watcher
const eventsWatcher = createEventsWatcher(workingDir, provider);
eventsWatcher.start();

// Handle shutdown
process.on("SIGINT", () => {
	log.logInfo("Shutting down...");
	eventsWatcher.stop();
	provider.stop();
	process.exit(0);
});

process.on("SIGTERM", () => {
	log.logInfo("Shutting down...");
	eventsWatcher.stop();
	provider.stop();
	process.exit(0);
});

provider.start();