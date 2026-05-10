/**
 * Inter-agent message bus.
 *
 * Rule: No agent talks directly to another. All communication goes through
 * the orchestrator, which acts as the communication bridge.
 *
 * The message bus provides typed channels for the different kinds of
 * messages agents need to exchange. The orchestrator subscribes to all
 * channels and routes/dispatches accordingly.
 *
 * Communication flows:
 *
 *   Worker ──handoff──→ Orchestrator ──distilled context──→ Validator
 *   Validator ──report──→ Orchestrator ──fix feature──→ Worker
 *   Worker ──escalation──→ Orchestrator ──question──→ Advisor
 *   Advisor ──guidance──→ Orchestrator ──filtered guidance──→ Worker
 *   Any ──blocked──→ Orchestrator ──handoff──→ Human
 */

import type { AgentRole, CombinedValidationReport, Feature, StructuredHandoff, ValidationIssue } from "../types.js";

// ============================================================================
// Message Types
// ============================================================================

/** Message from a worker completing a feature. */
export interface FeatureCompleteMessage {
	type: "feature_complete";
	from: string; // agent ID
	featureId: string;
	handoff: StructuredHandoff;
	timestamp: number;
}

/** Message from a worker that is stuck and needs help. */
export interface EscalationMessage {
	type: "escalation";
	from: string; // agent ID
	featureId: string;
	question: string;
	context: string; // what the worker has tried / discovered
	timestamp: number;
}

/** Message from a validator with its report. */
export interface ValidationReportMessage {
	type: "validation_report";
	from: string; // agent ID
	validatorRole: "scrutiny_validator" | "user_testing_validator";
	milestoneId: string;
	round: number;
	issues: ValidationIssue[];
	knowledgeUpdates: string[];
	passed: boolean;
	timestamp: number;
}

/** Message from the orchestrator assigning a feature to a worker. */
export interface FeatureAssignMessage {
	type: "feature_assign";
	to: string; // agent ID
	feature: Feature;
	injectedContext: string;
	timestamp: number;
}

/** Message from the orchestrator sending guidance to a worker. */
export interface GuidanceMessage {
	type: "guidance";
	to: string; // agent ID
	fromAdvisor: string; // advisor agent ID
	guidance: string;
	originalQuestion: string;
	timestamp: number;
}

/** Message from any agent requesting human intervention. */
export interface HumanHandoffMessage {
	type: "human_handoff";
	from: string; // agent ID
	reason: string;
	context: string;
	timestamp: number;
}

/** Union of all message types. */
export type AgentMessage_ =
	| FeatureCompleteMessage
	| EscalationMessage
	| ValidationReportMessage
	| FeatureAssignMessage
	| GuidanceMessage
	| HumanHandoffMessage;

type MessageHandler<T extends AgentMessage_> = (message: T) => Promise<void> | void;

/**
 * Typed message bus for inter-agent communication.
 *
 * The orchestrator is the only subscriber — it receives all messages and
 * routes them to the right agents with the right context distillation.
 */
export class MessageBus {
	private handlers = new Map<string, Set<MessageHandler<any>>>();
	private history: AgentMessage_[] = [];

	/**
	 * Subscribe to messages of a specific type.
	 */
	on<T extends AgentMessage_>(type: T["type"], handler: MessageHandler<T>): () => void {
		let set = this.handlers.get(type);
		if (!set) {
			set = new Set();
			this.handlers.set(type, set);
		}
		set.add(handler);
		return () => set!.delete(handler);
	}

	/**
	 * Send a message. All subscribers for the message type are notified.
	 */
	async send(message: AgentMessage_): Promise<void> {
		this.history.push(message);
		const handlers = this.handlers.get(message.type);
		if (!handlers) return;
		for (const handler of handlers) {
			await handler(message);
		}
	}

	/**
	 * Get all messages from a specific agent.
	 */
	getMessagesFrom(agentId: string): AgentMessage_[] {
		return this.history.filter((m) => "from" in m && m.from === agentId);
	}

	/**
	 * Get all messages to a specific agent.
	 */
	getMessagesTo(agentId: string): AgentMessage_[] {
		return this.history.filter((m) => "to" in m && m.to === agentId);
	}

	/**
	 * Get message history for debugging/audit.
	 */
	getHistory(): AgentMessage_[] {
		return [...this.history];
	}

	/**
	 * Clear message history (e.g., between missions).
	 */
	clear(): void {
		this.history = [];
	}
}
