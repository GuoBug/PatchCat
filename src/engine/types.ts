/**
 * @file    src/engine/types.ts
 * @version 2.0.0
 * @description
 *   Core domain types for the AI Prompt Flow Orchestrator.
 *
 *   This module is the **single source of truth** for every type that flows
 *   through the canvas UI, the DAG execution engine, and the persistence
 *   layer. It extends `@xyflow/react` primitives (`Node`, `Edge`) to keep
 *   the visual graph and the semantic workflow graph in perfect sync.
 *
 *   Design constraints:
 *   - Zero use of `any` — every bag-of-data uses `Record<string, unknown>`.
 *   - All optional fields are explicitly marked; no implicit `undefined`.
 *   - Types are ordered bottom-up so dependent types always appear after
 *     the types they reference.
 */

import type { Node, Edge } from '@xyflow/react';
import { RUNTIME_DEFAULTS } from '../config/runtime-defaults.ts';
import type { KnowledgeRerankOptions, RerankProtocol } from './rerank-client.ts';
import type { MemoryMessage, SessionData } from '../services/storage/session-storage.ts';

export type { KnowledgeRerankOptions, RerankProtocol, MemoryMessage, SessionData };

// ─────────────────────────────────────────────────────────────────────────────
// 1. Enumerations & Literal Unions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Discriminator for built-in node kinds.
 *
 * | Kind     | Responsibility                                           |
 * | -------- | -------------------------------------------------------- |
 * | `input`      | Captures workflow-level user parameters                   |
 * | `prompt`     | Assembles a prompt template with dynamic variable slots   |
 * | `llm`        | Calls a large language model (cloud or local)             |
 * | `code`       | Runs a lightweight JS / Python transformation             |
 * | `output`     | Aggregates and renders the final workflow response        |
 * | `knowledge`  | Retrieves semantic context from knowledge base (RAG)      |
 * | `condition`  | Evaluates conditional branch rules and routes execution   |
 * | `aggregator` | Merges outputs from multiple branches back into single path|
 * | `http`       | Invokes external REST APIs and Webhooks                   |
 * | `agent`      | Autonomous Agent with ReAct reasoning and dynamic tools   |
 * | `loop`       | Iterates over arrays with concurrency control             |
 * | `sub_workflow`| Modular sub-workflow execution with scope isolation       |
 * | `memory`     | Visual canvas memory retrieval primitive (PRD-020 Part A) |
 */
export type NodeType =
  | 'input'
  | 'prompt'
  | 'llm'
  | 'code'
  | 'output'
  | 'knowledge'
  | 'condition'
  | 'aggregator'
  | 'http'
  | 'agent'
  | 'loop'
  | 'sub_workflow'
  | 'memory';

/**
 * Execution lifecycle status for an individual node.
 *
 * State transitions:
 * ```
 *   idle ──▶ queued ──▶ running ──▶ success
 *                   │            ├──▶ error
 *                   │            └──▶ skipped
 * ```
 */
export type NodeStatus = 'idle' | 'queued' | 'running' | 'success' | 'error' | 'skipped' | 'cached';

/**
 * Runtime engine mode that determines *how* each node is executed.
 *
 * - `mock`           — Built-in fixture data; zero network calls.
 * - `byok_browser`   — Direct browser `fetch()` with user-supplied API keys.
 * - `local_server`   — Proxied through the local FastAPI backend (SSE).
 */
export type EngineMode = 'mock' | 'byok_browser' | 'local_server';

// ─────────────────────────────────────────────────────────────────────────────
// 2. Execution Telemetry
// ─────────────────────────────────────────────────────────────────────────────

/** Token-level usage counters returned by LLM providers. */
export interface TokenUsage {
  /** Number of tokens consumed by the prompt / input. */
  prompt: number;
  /** Number of tokens produced by the completion / output. */
  completion: number;
  /** Convenience total (`prompt + completion`). */
  total: number;
}

/**
 * Post-execution telemetry attached to a node after it finishes (or fails).
 *
 * This structure is intentionally **read-only** at the type level — it is
 * only ever written by the execution engine, never mutated by UI code.
 */
export interface NodeExecutionResult {
  /** Wall-clock execution time in milliseconds. */
  latencyMs?: number;
  /** LLM token consumption breakdown (only populated for `llm` nodes). */
  tokenUsage?: TokenUsage;
  /** Human-readable error message when the node terminates abnormally. */
  error?: string;
  /** Unix-epoch timestamp (ms) when execution completed or failed. */
  timestamp?: number;
  /** Model tier deployed during execution (Module 3) */
  modelTier?: ModelTier;
  /** Actual model identifier routed to (Module 3) */
  routedModel?: string;
  /** Whether execution escalated from primary to fallback tier (Module 3) */
  escalated?: boolean;
  /** Reason for escalation or routing decision (Module 3) */
  escalationReason?: ModelRoutingTriggerReason;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Node Data
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Business-level payload stored inside every workflow node's `data` slot.
 *
 * This is the *semantic* layer that sits on top of the React Flow `Node`
 * positional / rendering data. It carries:
 *
 * - **`inputs`**  — upstream-injected or manually configured variable map.
 * - **`outputs`** — the result map produced after execution.
 * - **`config`**  — node-kind-specific settings (model, temperature, template…).
 */
export interface WorkflowNodeData {
  /** Human-readable display label rendered on the canvas card. */
  label: string;

  /** Discriminator that drives per-kind rendering and execution logic. */
  type: NodeType;

  /** Current lifecycle status (painted as border color on the canvas). */
  status: NodeStatus;

  /**
   * Variable map injected from upstream edges or set manually.
   * Keys are slot names; values are resolved at execution time.
   *
   * @example
   * ```ts
   * { prompt: '{{input_1.user_query}}', context: '{{retriever.chunks}}' }
   * ```
   */
  inputs: Record<string, unknown>;

  /**
   * Result map produced after successful execution.
   * Downstream nodes reference these via `{{thisNodeId.outputKey}}`.
   */
  outputs: Record<string, unknown>;

  /**
   * Kind-specific configuration bag.
   *
   * Examples per `NodeType`:
   * - `input`  → `{ schema: {...}, defaultValues: {...} }`
   * - `prompt` → `{ template: '...' }`
   * - `llm`    → `{ model: 'gpt-4o', temperature: 0.7, topP: 1 }`
   * - `code`   → `{ runtime: 'javascript', script: '...' }`
   * - `output` → `{ format: 'markdown' }`
   */
  config: Record<string, unknown>;

  /** Post-execution telemetry; `undefined` until the node has been run. */
  executionResult?: NodeExecutionResult;

  /** Optional free-text description shown in the property panel. */
  description?: string;

  /**
   * Index signature required by `@xyflow/react`'s `Node<T>` generic
   * constraint (`T extends Record<string, unknown>`).
   */
  [key: string]: unknown;
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Graph Primitives (extending @xyflow/react)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A workflow node is a standard React Flow `Node` whose `data` slot carries
 * our domain-specific {@link WorkflowNodeData}.
 *
 * The generic parameter binds React Flow's internal type narrowing so that
 * `node.data.label`, `node.data.status`, etc. are fully typed without casts.
 */
export type WorkflowNode = Node<WorkflowNodeData, NodeType>;

/**
 * A workflow edge extends React Flow's `Edge` with mandatory handle IDs.
 *
 * `sourceHandle` and `targetHandle` are *required* (not optional as in the
 * base type) because every edge in our DAG must unambiguously reference a
 * specific output port on the source and an input port on the target.
 */
export type WorkflowEdge = Edge & {
  /** ID of the output port on the source node, or undefined/null for default port. */
  sourceHandle?: string | null;
  /** ID of the input port on the target node, or undefined/null for default port. */
  targetHandle?: string | null;
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. Workflow Metadata & Top-Level Graph
// ─────────────────────────────────────────────────────────────────────────────

/** Descriptive metadata envelope for a saved workflow. */
export interface WorkflowMetadata {
  /** Human-readable workflow name. */
  name: string;
  /** Optional multi-line description or changelog note. */
  description?: string;
  /** Author display name (for preset attribution). */
  author?: string;
  /** Free-form tags for filtering / search. */
  tags?: string[];
  /** ISO-8601 creation timestamp. */
  createdAt: string;
  /** ISO-8601 last-modified timestamp. */
  updatedAt: string;
}

/**
 * The complete, self-contained representation of a workflow.
 *
 * This is the JSON shape that is:
 * - **persisted** to LocalStorage or the backend.
 * - **exported / imported** as preset templates.
 * - **validated** against `graph-schema-specification.json`.
 */
export interface WorkflowGraph {
  /** Unique workflow identifier (UUID v4). */
  workflowId: string;
  /** Semantic version of the graph schema (for migrations). */
  version?: string;
  /** Descriptive metadata. */
  metadata: WorkflowMetadata;
  /** Ordered list of all nodes in the graph. */
  nodes: WorkflowNode[];
  /** Ordered list of all directed edges in the graph. */
  edges: WorkflowEdge[];
  /** Last-saved canvas viewport (for restoring the user's view). */
  viewport?: { x: number; y: number; zoom: number };
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Execution Event Stream
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Discriminated union tag for events emitted during workflow execution.
 * Both the browser engine (AsyncGenerator) and the server engine (SSE)
 * emit the same set of event types.
 */
export type ExecutionEventType =
  | 'WORKFLOW_START'
  | 'NODE_START'
  | 'NODE_CHUNK'
  | 'NODE_COMPLETE'
  | 'NODE_ERROR'
  | 'NODE_SKIPPED'
  | 'WORKFLOW_COMPLETE'
  | 'WORKFLOW_ERROR'
  | 'AGENT_TOOL_CALL'
  | 'AGENT_ITERATION';

/** Type-safe payload map keyed by {@link ExecutionEventType}. */
export interface ExecutionEventPayloadMap {
  WORKFLOW_START: { graphId: string; timestamp: number; totalNodes: number };
  NODE_START: {
    nodeId: string;
    nodeType: NodeType;
    timestamp: number;
    inputs: Record<string, unknown>;
  };
  NODE_CHUNK: {
    nodeId: string;
    delta: string;
    fullContent: string;
    reasoningDelta?: string;
    fullReasoning?: string;
  };
  NODE_COMPLETE: { nodeId: string; output: Record<string, unknown>; durationMs: number };
  NODE_ERROR: { nodeId: string; error: string; durationMs: number };
  NODE_SKIPPED: { nodeId: string; reason: string };
  WORKFLOW_COMPLETE: {
    outputs: Record<string, unknown>;
    totalDurationMs: number;
    timestamp: number;
    runRecord?: RunHistoryRecord;
  };
  WORKFLOW_ERROR: {
    error: string;
    failedNodeId?: string;
    timestamp: number;
    runRecord?: RunHistoryRecord;
  };
  AGENT_TOOL_CALL: {
    nodeId: string;
    iterationIndex: number;
    toolName: string;
    toolArgs: Record<string, unknown>;
    toolResult?: unknown;
  };
  AGENT_ITERATION: {
    nodeId: string;
    iterationIndex: number;
    maxIterations: number;
    action: 'thinking' | 'tool_call' | 'tool_result' | 'final_answer';
    content?: string;
  };
}

/**
 * A single typed event emitted by the execution engine.
 *
 * @typeParam T — The specific event type for narrowing `payload`.
 *
 * @example
 * ```ts
 * function handleEvent(event: ExecutionEvent) {
 *   if (event.type === 'NODE_CHUNK') {
 *     console.log(event.payload.delta); // ← fully typed
 *   }
 * }
 * ```
 */
export type ExecutionEvent = {
  [K in ExecutionEventType]: {
    type: K;
    payload: ExecutionEventPayloadMap[K];
  };
}[ExecutionEventType];

// ─────────────────────────────────────────────────────────────────────────────
// 7. Graph Validation
// ─────────────────────────────────────────────────────────────────────────────

/** Result returned by the topology validator before execution begins. */
export interface GraphValidationResult {
  /** `true` when the graph passes all pre-flight checks. */
  valid: boolean;
  /** Human-readable error descriptions (empty when `valid` is `true`). */
  errors: string[];
  /** Non-fatal pre-flight warnings (e.g. unconnected condition branches). */
  warnings?: string[];
  /** Node IDs involved in a cycle (only populated when a cycle exists). */
  cycleNodes?: string[];
  /** Layer-by-layer execution plan (only populated when `valid` is `true`). */
  executionLayers?: string[][];
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Execution Configuration
/** Standard topological input graph representation. */
export interface GraphInput {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/**
 * Retrieval tuning options for the knowledge retrieval port.
 * Domain-agnostic: describes ranking strategy only, never business semantics.
 */
export interface KnowledgeRetrievePortOptions {
  searchMode?: 'hybrid' | 'bm25' | 'vector';
  bm25Weight?: number;
  vectorWeight?: number;
  rrfK?: number;
  rerank?: KnowledgeRerankOptions;
  embedding?: {
    provider: 'siliconflow' | 'openai' | 'ollama' | 'custom';
    model: string;
    dimension?: number;
    baseUrl?: string;
    apiKey?: string;
  };
  strictRelevanceFloor?: boolean;
  maxContextTokens?: number;
  preferNewest?: boolean;
}

/**
 * Port the engine expects for knowledge retrieval.
 *
 * The engine owns this contract; the storage layer implements it. Injected via
 * `WorkflowRunOptions.context.knowledgeAdapter` (typed `unknown` to avoid a
 * circular import) and structurally narrowed to this port at the call site.
 *
 * Any implementation MUST accept and honour the trailing `options` argument —
 * silently dropping it is a contract violation.
 */
export interface KnowledgeRetrievePort {
  retrieve(
    kbId: string,
    query: string,
    topK?: number,
    scoreThreshold?: number,
    options?: KnowledgeRetrievePortOptions,
  ): Promise<{
    context: string;
    chunks: unknown[];
    abstained?: boolean;
    abstain_reason?: 'empty_kb' | 'no_query_match' | 'below_relevance_floor';
    retrieval_summary?: {
      query_tokens: string[];
      total_active_chunks: number;
      bm25_hits: number;
      vector_hits: number;
      filtered_below_floor: number;
      omitted_by_budget: number;
      used_tokens: number;
      budget_tokens?: number;
      unused_tokens?: number;
    };
    vector_status?: 'disabled' | 'active' | 'degraded';
    vector_error?: string;
  }>;
}

/** Options bag passed to `IWorkflowEngineAdapter.executeWorkflow()`. */
export interface WorkflowRunOptions {
  /** Global inputs fed into every `input`-type node. */
  inputs?: Record<string, unknown>;
  /** Max number of nodes executed concurrently within a single layer. */
  maxConcurrency?: number;
  /** Per-node hard timeout in milliseconds. */
  timeoutMs?: number;
  /** Provider → API key mapping for BYOK browser mode. */
  apiKeys?: Record<string, string>;
  /** Abort signal for cooperative cancellation. */
  signal?: AbortSignal;
  /** When true, skips real LLM provider network calls and returns simulated outputs for dry-run/flow validation. */
  skipLLM?: boolean;
  /** When true, runs in validation-only mode. */
  validationOnly?: boolean;
  /** When true, re-uses cached node.data.outputs from successful nodes and only executes target/failed nodes and their downstream dependents. */
  resumeFromExisting?: boolean;
  /** Explicit list of target node IDs to re-execute in resume mode. */
  targetNodeIds?: string[];
  /** When executing a single node, whether to continue executing downstream dependent nodes upon success. */
  resumeDownstream?: boolean;
  /** Context dependency injection for headless/Worker/testing execution without React Zustand stores */
  context?: {
    settings?: {
      hasKey?: boolean;
      baseUrl?: string;
      apiKey?: string;
      provider?: string;
      model?: string;
      availableModels?: string[];
    };
    knowledgeAdapter?: unknown;
    sessionStorage?: unknown;
    subWorkflows?: Record<string, GraphInput>;
    strictSubWorkflow?: boolean;
    scenarioResolver?: (scenarioId: string) => {
      id?: string;
      defaultResponses?: string[];
      defaultFinishReasons?: string[];
    } | undefined;
    [key: string]: unknown;
  };
  /** Scoped conversation session key for MemoryNode retrieval (Phase 4.20 / PRD-020 Part A). */
  sessionKey?: string;
  /** ID of the workflow being executed, used for audit telemetry. */
  workflowId?: string;
  /** Title/label of the workflow being executed. */
  workflowTitle?: string;
  /** Mode that initiated execution ('manual' | 'chat' | 'api'). Default: 'manual'. */
  triggerMode?: WorkflowTriggerMode;
  /** Node ID to resume execution from using cached immutable ancestors (Phase 4.10 / v0.4.10). */
  resumeFromNodeId?: string;
  /** Specific checkpoint ID to hydrate ancestor state from. If omitted, uses the latest checkpoint for the workflow. */
  checkpointId?: string;
  /** When true, marks execution as a single-node testbench run where mock injections / test scenarios are permitted. */
  isNodeTest?: boolean;
  /** When true, permits node-level simulation configurations (e.g. simulationResponses, testScenario). */
  enableNodeSimulation?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. Condition, Aggregator & HTTP Configuration Interfaces
// ─────────────────────────────────────────────────────────────────────────────

export type ConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'greater_than'
  | 'less_than'
  | 'is_empty'
  | 'is_not_empty'
  | 'regex_match';

export interface ConditionRule {
  id?: string;
  variable: string;
  operator: ConditionOperator;
  value: string | number;
  targetHandle: string;
}

export interface ConditionNodeConfig {
  mode?: 'rules' | 'expression';
  expression?: string;
  expressionTargetHandle?: string;
  conditions: ConditionRule[];
  logicalOperator?: 'AND' | 'OR';
  defaultBranch?: string;
}

export type AggregatorMode = 'first_available' | 'merge_all' | 'wait_all';

export interface AggregatorNodeConfig {
  mode: AggregatorMode;
  outputKey?: string;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type HttpBodyType = 'none' | 'json' | 'form-data' | 'x-www-form-urlencoded' | 'raw';
export type HttpAuthType = 'none' | 'bearer' | 'basic' | 'api-key';
export type HttpResponseType = 'json' | 'text' | 'auto';

export interface HttpRetryConfig {
  maxRetries: number;
  retryDelayMs: number;
  retryOn?: number[];
}

export interface HttpAuthConfig {
  token?: string;
  username?: string;
  password?: string;
  keyName?: string;
  keyValue?: string;
  addTo?: 'header' | 'query';
}

export interface HttpNodeConfig {
  method: HttpMethod;
  url: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  bodyType?: HttpBodyType;
  bodyContent?: string;
  timeout?: number;
  retryConfig?: HttpRetryConfig;
  responseType?: HttpResponseType;
  authType?: HttpAuthType;
  authConfig?: HttpAuthConfig;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. Tool Calling, Agent, Loop & Sub-Workflow Configuration
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ToolCallResult {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type AgentToolType = 'builtin_http' | 'builtin_code' | 'canvas_node' | 'custom_schema';

export interface AgentToolBinding {
  id: string;
  name: string;
  description: string;
  type: AgentToolType;
  targetNodeId?: string;
  schema?: Record<string, unknown>;
  implementation?: string;
}

export interface AgentNodeConfig {
  systemPrompt: string;
  tools: AgentToolBinding[];
  maxIterations: number;
  stopCondition?: string;
  model?: string;
  temperature?: number;
  maxTokenBudget?: number;
  loopDetectionEnabled?: boolean;
  loopDetectionThreshold?: number;
  // Module 2: Context Engineering options (optional per-node overrides)
  maxContextTokens?: number;
  maxToolResultChars?: number;
  maxHistoryTurns?: number;
  // Module 3: Model Routing & Multi-Tier Cascade options
  modelRouting?: ModelRoutingConfig;
}

export interface LoopNodeConfig {
  inputArrayVariable: string;
  targetWorkflowId?: string;
  maxConcurrency: number;
  itemTimeoutMs: number;
}

export interface SubWorkflowNodeConfig {
  targetWorkflowId: string;
  inputMapping: Record<string, string>;
  outputMapping: Record<string, string>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11b. Memory Node Configuration & Output (Phase 4.20 / PRD-020 Part A)
// ─────────────────────────────────────────────────────────────────────────────

export interface MemoryNodeConfig {
  /** Output contents to include */
  include: {
    summary: boolean;        // Rolling summary (chat_summary)
    recentWindow: boolean;   // Recent verbatim window (chat_history)
    pinned: boolean;         // Pinned messages (isPinned)
  };
  recentRounds: number;      // Override workflow-level maxHistoryRounds (0 = inherit)
  maxTokens: number;         // Node-level token budget limit (0 = unlimited / inherit)
  format: 'text' | 'messages'; // Plain text concatenation or ChatML Message[] array
}

export interface MemoryNodeOutput {
  summary: string;
  history: string | MemoryMessage[];
  pinned: string;
  meta: {
    session_status: 'active' | 'empty' | 'no_session';
    rounds: number;
    tokens: number;
    truncated: boolean;
  };
}

export interface SessionStoragePort {
  getSessionData(workflowId: string, sessionId?: string): Promise<SessionData>;
  getSessionMessages(workflowId: string, sessionId?: string): Promise<MemoryMessage[]>;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11c. Structured Output & LLM Node Configuration
// ─────────────────────────────────────────────────────────────────────────────

export type ResponseFormatMode = 'json_schema' | 'json_object' | 'none';

export interface ResponseFormatConfig {
  type: ResponseFormatMode;
  jsonSchema?: {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
  };
}

export interface StructuredOutputError {
  path: string;
  message: string;
  code?: string;
  receivedValue?: unknown;
  expectedRule?: string;
  suggestion?: string;
}

export interface ValidationFallbackOutput {
  _validationFailed: true;
  errors: StructuredOutputError[];
  raw: string;
  fallbackReason: 'schema_mismatch' | 'token_truncated' | 'empty_output' | 'max_retries_exceeded' | 'syntax_error';
  response?: string;
  [key: string]: unknown;
}

export interface ZodFieldDef {
  type: 'string' | 'number' | 'boolean' | 'enum' | 'array' | 'object';
  description?: string;
  required?: boolean;
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  enum?: string[];
  items?: ZodFieldDef;
  properties?: Record<string, ZodFieldDef>;
}

export interface ZodSchemaConfig {
  name?: string;
  strict?: boolean;
  fields?: Record<string, ZodFieldDef>;
  schema?: unknown;
}

export type SelfHealingEscalationLevel =
  | 'surgical_prescription'
  | 'golden_exemplar'
  | 'clean_empty_retry'
  | 'truncation_compression';

export interface SelfHealingTraceStep {
  round: number;
  rawOutput: string;
  syntaxValid: boolean;
  semanticValid: boolean;
  errors?: StructuredOutputError[];
  finishReason?: string;
  feedbackPrompt?: string;
  timestamp?: number;
  escalationLevel?: SelfHealingEscalationLevel;
  healedFromTruncation?: boolean;
}

export type LLMSimulationMode = 'offline_mock' | 'mock_first_round_then_real' | 'live_api';

export interface LLMNodeConfig {
  model?: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  systemPrompt?: string;
  responseFormat?: ResponseFormatConfig | ResponseFormatMode;
  zodSchemaConfig?: ZodSchemaConfig | unknown;
  schema?: unknown;
  zodSchema?: unknown;
  maxSelfHealingRetries?: number;
  testScenario?: string;
  simulationResponses?: string[];
  simulationFinishReasons?: string[];
  forceSimulation?: boolean;
  simulationMode?: LLMSimulationMode;
  mockFirstRoundOnly?: boolean;
  // Module 3: Model Routing & Multi-Tier Cascade options
  modelRouting?: ModelRoutingConfig;
}

// ─────────────────────────────────────────────────────────────────────────────
// 11c. Module 3: Model Routing & Multi-Tier Cascade Configuration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Model tier for multi-model cascade routing.
 * Strictly decoupled from prompt-level `SelfHealingEscalationLevel` ('surgical_prescription' | 'golden_exemplar')
 * to eliminate naming collision between prompt repairs and model escalations.
 */
export type ModelTier = 'tier1_cheap' | 'tier2_strong';

export type ModelRoutingTriggerReason =
  | 'primary_default'
  | 'cheap_self_healing'
  | 'cheap_budget_exhausted'
  | 'semantic_conflict_gate';

export interface ModelRoutingConfig {
  /** Whether multi-model cascading routing is enabled */
  enabled?: boolean;
  /** Primary / cheap tier model (e.g. 'Qwen/Qwen2.5-7B-Instruct') */
  primaryModel?: string;
  /** Fallback / strong tier model (e.g. 'deepseek-ai/DeepSeek-V3' or 'gemini-3.5-flash-lite') */
  fallbackModel?: string;
  /**
   * Optional candidate rotation queue for strong tier models.
   * If provided, the router tries each model in order upon failure (429/503/error),
   * providing multi-model quota pooling and automatic failover.
   */
  fallbackModels?: string[];
  /**
   * Maximum self-healing retries with the cheap model before escalating to strong model.
   * Default: 2.
   * Architectural rule: T2 cases (37%) self-heal on cheap model without escalating.
   * Escalation only triggers after cheap retries are exhausted (attempt >= maxCheapRetries).
   */
  maxCheapRetries?: number;
  /**
   * Dual-track Track 2: Heuristic semantic conflict detection.
   * When enabled, checks for action-description precedence conflicts (F7).
   */
  enableSemanticConflictGate?: boolean;
}

export interface ModelRoutingTraceStep {
  round: number;
  modelTier: ModelTier;
  model: string;
  reason: ModelRoutingTriggerReason;
  escalated: boolean;
  costSavingsRatio?: number;
  timestamp: number;
}

export interface CandidateAttemptRecord {
  model: string;
  attemptIndex: number;
  outcome: 'ok' | 'contract_fail' | 'http_429' | 'http_503' | 'network' | 'error';
  errorMessage?: string;
  durationMs: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// 12. Node Default Config Factories
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the canonical default `config` bag for a given node type.
 * Used by `addNode()` in the store to populate newly created nodes.
 */
export function getDefaultNodeConfig(type: NodeType): Record<string, unknown> {
  switch (type) {
    case 'input':
      return { schema: {}, defaultValues: {} };
    case 'prompt':
      return { template: '' };
    case 'llm':
      return {
        model: 'gpt-4o-mini',
        temperature: 0.7,
        topP: 1,
        maxTokens: 2048,
        responseFormat: 'none',
        maxSelfHealingRetries: 2,
      };
    case 'code':
      return { runtime: 'javascript', script: '' };
    case 'output':
      return { format: 'markdown' };
    case 'knowledge':
      return { knowledgeBaseId: '', query: '', topK: 3, scoreThreshold: 0.0 };
    case 'condition':
      return {
        mode: 'rules',
        expression: '',
        expressionTargetHandle: 'if_true',
        conditions: [
          {
            id: 'rule_1',
            variable: '',
            operator: 'equals',
            value: '',
            targetHandle: 'if_true',
          },
        ],
        logicalOperator: 'AND',
        defaultBranch: 'else',
      };
    case 'aggregator':
      return {
        mode: 'first_available',
        outputKey: 'result',
      };
    case 'http':
      return {
        method: 'GET',
        url: '',
        headers: {},
        queryParams: {},
        bodyType: 'none',
        bodyContent: '',
        timeout: RUNTIME_DEFAULTS.HTTP_NODE_TIMEOUT_MS,
        retryConfig: {
          maxRetries: 1,
          retryDelayMs: 1000,
          retryOn: [500, 502, 503, 504],
        },
        responseType: 'json',
        authType: 'none',
        authConfig: {},
      };
    case 'agent':
      return {
        systemPrompt: 'You are a helpful assistant. Use the available tools to answer user questions accurately.',
        tools: [],
        maxIterations: RUNTIME_DEFAULTS.AGENT_DEFAULT_MAX_ITERATIONS,
        temperature: 0.7,
        maxTokenBudget: RUNTIME_DEFAULTS.AGENT_TOKEN_BUDGET,
        loopDetectionEnabled: RUNTIME_DEFAULTS.AGENT_LOOP_DETECTION_ENABLED,
        loopDetectionThreshold: RUNTIME_DEFAULTS.AGENT_LOOP_DETECTION_THRESHOLD,
        maxContextTokens: 0,
        maxToolResultChars: RUNTIME_DEFAULTS.TOOL_RESULT_MAX_CHARS,
        maxHistoryTurns: RUNTIME_DEFAULTS.AGENT_MAX_HISTORY_TURNS,
      };
    case 'loop':
      return {
        inputArrayVariable: '',
        maxConcurrency: 1,
        itemTimeoutMs: RUNTIME_DEFAULTS.LOOP_NODE_ITEM_TIMEOUT_MS,
      };
    case 'sub_workflow':
      return {
        targetWorkflowId: '',
        inputMapping: {},
        outputMapping: {},
      };
    case 'memory':
      return {
        include: {
          summary: true,
          recentWindow: true,
          pinned: true,
        },
        recentRounds: 5,
        maxTokens: 0,
        format: 'text',
      };
  }
}

/**
 * Returns a human-readable default label for a newly created node.
 */
export function getDefaultNodeLabel(type: NodeType): string {
  const labels: Record<NodeType, string> = {
    input: 'Input',
    prompt: 'Prompt Template',
    llm: 'LLM Call',
    code: 'Code Transform',
    output: 'Output',
    knowledge: 'Knowledge Retrieval',
    condition: 'IF / ELSE Condition',
    aggregator: 'Variable Aggregator',
    http: 'HTTP Request',
    agent: 'AI Agent',
    loop: 'Loop Iterator',
    sub_workflow: 'Sub-Workflow',
    memory: 'Conversation Memory',
  };
  return labels[type];
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. Run Observability & Trace Contracts (Phase 4.8 / v0.4.8)
// ─────────────────────────────────────────────────────────────────────────────

/** Status of an entire workflow run */
export type WorkflowRunStatus =
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'success'
  | 'error'
  | 'cancelled'
  | 'running';

/** Mode that initiated the workflow execution */
export type WorkflowTriggerMode = 'manual' | 'chat' | 'api' | 'subworkflow';

/**
 * Freeze-frame execution snapshot for a single node within a workflow run.
 */
export interface NodeRunSnapshot {
  nodeId: string;
  nodeName?: string;
  nodeLabel: string;
  nodeType: NodeType;
  status: NodeStatus;
  waveIndex: number;
  startedAt: number;
  completedAt: number;
  durationMs: number;
  ttftMs?: number;
  inputsSnapshot: Record<string, unknown>;
  outputsSnapshot: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  tokens?: TokenUsage;
  tokenUsage?: TokenUsage;
  costUSD?: number;
  estimatedCostUSD?: number;
  model?: string;
  spanId?: string;
  parentSpanId?: string;
  spanAttributes?: Record<string, unknown>;
  error?: string;
  toolCalls?: Array<{
    tool: string;
    args: unknown;
    result: unknown;
    durationMs: number;
  }>;
}

/**
 * OpenTelemetry / OpenInference-compliant Span representation for client export.
 */
export interface OTelSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'INTERNAL' | 'CLIENT' | 'SERVER';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: {
    code: 'OK' | 'ERROR' | 'UNSET';
    message?: string;
  };
  attributes: Record<string, string | number | boolean | undefined>;
}

/**
 * OpenTelemetry OTLP-like JSON export payload.
 */
export interface OTelExportTrace {
  resourceSpans: Array<{
    resource: {
      attributes: Record<string, string | number | boolean>;
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OTelSpan[];
    }>;
  }>;
}

/**
 * Full persistent execution record for a single workflow run, stored in IndexedDB.
 */
export interface RunHistoryRecord {
  id: string;
  runId: string;
  traceId: string;
  workflowId: string;
  workflowTitle?: string;
  startedAt: number;
  completedAt: number;
  durationMs: number;
  totalDurationMs: number;
  status: WorkflowRunStatus;
  triggerMode: WorkflowTriggerMode;
  totalTokens: TokenUsage;
  estimatedCostUSD: number;
  totalCostUSD: number;
  nodeSnapshots: Record<string, NodeRunSnapshot>;
  stepSnapshots: NodeRunSnapshot[];
  spans: OTelSpan[];
  otelTrace?: OTelExportTrace;
  error?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 14. Immutable Checkpointing & Resumable DAG Execution (Phase 4.10 / v0.4.10)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Immutable per-node state snapshot within a DAG execution checkpoint.
 */
export interface NodeCheckpointState {
  nodeId: string;
  nodeType: string;
  status: 'idle' | 'running' | 'success' | 'error' | 'skipped' | 'cached';
  inputsSnapshot?: Record<string, unknown>;
  outputsSnapshot?: Record<string, unknown>;
  errorMessage?: string;
  durationMs: number;
  tokensUsed?: TokenUsage;
  configHash: string;
  completedAt?: number;
}

/**
 * Full immutable DAG execution checkpoint stored in IndexedDB.
 * Allows safe, zero-token breakpoint resumption across browser reloads or network blips.
 */
export interface DAGCheckpoint {
  id: string;                  // Primary key for IndexedDB
  checkpointId: string;        // Unique identifier (e.g., chk_1727092800000_abc123)
  runId: string;               // Workflow run instance ID
  workflowId: string;          // Owning workflow ID
  timestamp: number;           // Creation timestamp
  graphTopologyHash: string;   // Structural hash of graph nodes and edges
  currentWaveIndex: number;    // Wave index at checkpoint moment
  totalWaves: number;          // Total planned execution waves
  isCompleted: boolean;        // Whether execution reached full graph completion
  failedNodeIds: string[];     // Node IDs currently in failed state
  contextBag: Record<string, Record<string, unknown>>; // Immutable snapshot of execution context
  nodeStates: Record<string, NodeCheckpointState>;     // Snapshot of each node's state
}
