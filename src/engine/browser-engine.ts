/**
 * @file    src/engine/browser-engine.ts
 * @version 2.1.0
 * @description
 *   Pure-frontend workflow execution engine with real-time SSE streaming.
 *
 *   This adapter implements the complete DAG scheduling loop entirely inside the browser:
 *   - Real SSE streaming calls for Google Gemini, DeepSeek, OpenAI, SiliconFlow, Ollama.
 *   - Real-time NODE_CHUNK event distribution to drive typewriter UI updates.
 *   - Kahn's topological sort and layer-by-layer parallel wave concurrency.
 *   - Cooperative cancellation via AbortSignal.
 *   - Seamless graceful fallback to simulated mock responses when keys are absent.
 */

import type {
  WorkflowNode,
  WorkflowEdge,
  WorkflowRunOptions,
  ExecutionEvent,
  GraphValidationResult,
  EngineMode,
  NodeType,
  ConditionRule,
  ConditionNodeConfig,
  AggregatorNodeConfig,
  HttpNodeConfig,
  HttpMethod,
  AgentNodeConfig,
  TokenUsage,
  DAGCheckpoint,
  NodeCheckpointState,
  KnowledgeRetrievePort,
  KnowledgeRerankOptions,
  LLMNodeConfig,
} from './types';
import {
  executeWithSelfHealing,
  resolveZodSchema,
} from './structured-output.ts';
import {
  executeWithModelRouting,
} from './model-router.ts';
import {
  topologicalSort,
  validateGraphTopology,
  computeAncestors,
  computeDescendants,
  computeNodeConfigHash,
  computeGraphTopologyHash,
} from './topological-sort.ts';
import { resolveObjectVariables } from './variable-resolver.ts';
import { streamChatCompletion, type ChatMessage } from './llm-client.ts';
import { runSandboxedScript, evaluateSandboxedCondition } from './sandbox-executor.ts';
import { isUnsafeRegexPattern } from './regex-safety.ts';
import { useSettingsStore } from '../stores/settings-store.ts';
import { useKnowledgeStore } from '../stores/knowledge-store.ts';
import { logger } from './logger.ts';
import { RUNTIME_DEFAULTS, DEFAULT_RUNTIME_PROTECTION } from '../config/runtime-defaults.ts';
import { TelemetryTracer } from '../services/telemetry/otel-tracer.ts';
import { estimateTokenCostUSD } from '../config/model-pricing.ts';
import { indexedDb } from '../services/storage/indexeddb-adapter.ts';
import { NODE_EXECUTORS } from './nodes/index.ts';
import {
  estimateContextBreakdown,
  resolveModelContextLimit,
  clampToolResult,
  applySlidingWindowPruning,
  ContextTracker,
  type ClampedToolMetric,
} from './context-manager.ts';

// ─────────────────────────────────────────────────────────────────────────────
// Internal Types & Evaluators
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Evaluates a single ConditionRule against an actual value.
 */
export function evaluateCondition(rule: ConditionRule, actualValue: unknown): boolean {
  const op = rule.operator;
  const targetVal = rule.value;

  const strVal = actualValue === null || actualValue === undefined ? '' : String(actualValue);
  const numVal = typeof actualValue === 'number' ? actualValue : parseFloat(strVal);
  const targetNum = typeof targetVal === 'number' ? targetVal : parseFloat(String(targetVal));

  switch (op) {
    case 'equals':
      return (
        strVal.trim().toLowerCase() ===
        String(targetVal ?? '')
          .trim()
          .toLowerCase()
      );
    case 'not_equals':
      return (
        strVal.trim().toLowerCase() !==
        String(targetVal ?? '')
          .trim()
          .toLowerCase()
      );
    case 'contains':
      return strVal.toLowerCase().includes(String(targetVal ?? '').toLowerCase());
    case 'not_contains':
      return !strVal.toLowerCase().includes(String(targetVal ?? '').toLowerCase());
    case 'greater_than':
      return !isNaN(numVal) && !isNaN(targetNum) && numVal > targetNum;
    case 'less_than':
      return !isNaN(numVal) && !isNaN(targetNum) && numVal < targetNum;
    case 'is_empty':
      return actualValue === null || actualValue === undefined || strVal.trim() === '';
    case 'is_not_empty':
      return actualValue !== null && actualValue !== undefined && strVal.trim() !== '';
    case 'regex_match':
      try {
        const targetStr = String(targetVal);
        if (targetStr.length > 250 || strVal.length > 50000) {
          return false;
        }
        if (isUnsafeRegexPattern(targetStr)) {
          return false;
        }
        const regex = new RegExp(targetStr, 'i');
        return regex.test(strVal);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

interface InternalNodeResult {
  nodeId: string;
  status: 'success' | 'error';
  output: Record<string, unknown>;
  error?: string;
  durationMs: number;
  tokens?: TokenUsage;
  model?: string;
  ttftMs?: number;
  modelTier?: string;
  routedModel?: string;
  escalated?: boolean;
  escalationReason?: string;
}

interface GraphInput {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

/**
 * Validates and maps a node's configured model to the active provider's capabilities.
 * If a preset template has a hardcoded model from a different vendor (e.g. 'gpt-4o-mini' when active provider is Google),
 * this falls back safely to the active provider's default model (e.g. 'gemini-2.5-flash').
 */
export function resolveTargetModel(
  configuredModel: string | undefined,
  providerId: string,
  availableModels: string[] = [],
  defaultModel: string,
): string {
  if (!configuredModel || configuredModel.trim() === '') {
    return defaultModel;
  }

  const clean = configuredModel.trim();
  // If explicitly listed in available models, it's valid
  if (availableModels.includes(clean)) {
    return clean;
  }

  // Cross-provider mismatch detection:
  // 1. Google Gemini requires gemini-* models
  if (providerId === 'google') {
    if (!clean.toLowerCase().includes('gemini')) {
      return defaultModel;
    }
  }
  // 2. DeepSeek requires deepseek-* models
  if (providerId === 'deepseek') {
    if (!clean.toLowerCase().includes('deepseek')) {
      return defaultModel;
    }
  }
  // 3. OpenAI requires gpt-*, o1-*, o3-*, text-* models
  if (providerId === 'openai') {
    if (
      clean.startsWith('gemini-') ||
      clean.startsWith('claude-') ||
      clean.startsWith('deepseek-')
    ) {
      return defaultModel;
    }
  }

  // 4. Anthropic requires claude-* models
  if (providerId === 'anthropic') {
    if (!clean.toLowerCase().includes('claude')) {
      return defaultModel;
    }
  }

  return clean;
}

/**
 * Lightweight Async Event Queue for real-time streaming event delivery.
 */
class AsyncEventQueue<T> {
  private queue: T[] = [];
  private resolver: (() => void) | null = null;
  private isClosed = false;

  push(item: T): void {
    this.queue.push(item);
    if (this.resolver) {
      this.resolver();
      this.resolver = null;
    }
  }

  close(): void {
    this.isClosed = true;
    if (this.resolver) {
      this.resolver();
      this.resolver = null;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.isClosed) break;
      await new Promise<void>((resolve) => {
        this.resolver = resolve;
      });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Engine Implementation
// ─────────────────────────────────────────────────────────────────────────────

export class BrowserWorkflowEngine {
  public readonly mode: EngineMode = 'mock';
  private abortController: AbortController | null = null;
  /**
   * Application-level default scenario resolver hook for mock simulation execution.
   * Can be configured at bootstrap (e.g. `main.tsx`) so that any engine execution without
   * an explicit `options.context.scenarioResolver` falls back cleanly to registered presets.
   */
  public static defaultScenarioResolver?: (scenarioId: string) => {
    id?: string;
    defaultResponses?: string[];
    defaultFinishReasons?: string[];
  } | undefined;

  /**
   * Registers a default scenario resolver at the application layer.
   * Enables dependency inversion: engine defines interface, application boots presets.
   */
  public static setDefaultScenarioResolver(
    resolver: (scenarioId: string) => {
      id?: string;
      defaultResponses?: string[];
      defaultFinishReasons?: string[];
    } | undefined,
  ): void {
    BrowserWorkflowEngine.defaultScenarioResolver = resolver;
  }

  /** Run the topology validator without executing anything. */
  public validateGraph(graph: GraphInput): GraphValidationResult {
    return validateGraphTopology(graph);
  }

  /** Cooperatively cancel the current run. */
  public abort(): void {
    this.abortController?.abort();
    this.abortController = null;
  }

  /** Resolves effective settings with IoC dependency injection fallback */
  private resolveSettings(options?: WorkflowRunOptions) {
    const injected = options?.context?.settings as Record<string, unknown> | undefined;
    if (injected) {
      return {
        hasKey: (injected.hasKey as boolean | undefined) ?? Boolean(injected.apiKey),
        baseUrl: (injected.baseUrl as string) || 'https://api.openai.com',
        apiKey: (injected.apiKey as string) || '',
        provider: (injected.provider as string) || 'openai',
        model: (injected.model as string) || 'gpt-4o',
        availableModels: (injected.availableModels as string[]) || [],
        storageMode: 'local',
        serverBaseUrl: 'http://localhost:8000',
        runtimeProtection: (injected.runtimeProtection as typeof DEFAULT_RUNTIME_PROTECTION) || DEFAULT_RUNTIME_PROTECTION,
      };
    }
    if (typeof window !== 'undefined') {
      try {
        const settingsStore = useSettingsStore.getState();
        const cfg = settingsStore.getEffectiveConfig();
        const activeProviderConfig = settingsStore.providers[cfg.provider];
        return {
          hasKey: cfg.hasKey,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          provider: cfg.provider,
          model: cfg.model,
          availableModels: activeProviderConfig?.availableModels || [],
          storageMode: settingsStore.storageMode,
          serverBaseUrl: settingsStore.serverBaseUrl || 'http://localhost:8000',
          runtimeProtection: settingsStore.runtimeProtection || DEFAULT_RUNTIME_PROTECTION,
        };
      } catch (err: unknown) {
        logger.detailed('WorkflowEngine', 'SettingsStore unavailable during resolution, falling back to defaults', { error: String(err) });
      }
    }
    return {
      hasKey: false,
      baseUrl: '',
      apiKey: '',
      provider: 'mock',
      model: 'mock',
      availableModels: [],
      storageMode: 'local',
      serverBaseUrl: 'http://localhost:8000',
      runtimeProtection: DEFAULT_RUNTIME_PROTECTION,
    };
  }

  /** Resolves knowledge retriever with IoC dependency injection fallback */
  private resolveKnowledgeAdapter(options?: WorkflowRunOptions): KnowledgeRetrievePort | undefined {
    if (options?.context?.knowledgeAdapter) {
      return options.context.knowledgeAdapter as KnowledgeRetrievePort;
    }
    if (typeof window !== 'undefined') {
      try {
        const store = useKnowledgeStore.getState();
        return {
          retrieve: store.retrieve.bind(store),
        };
      } catch (err: unknown) {
        logger.detailed('WorkflowEngine', 'KnowledgeStore unavailable during resolution, falling back to undefined', { error: String(err) });
      }
    }
    return undefined;
  }

  /**
   * Main execution loop — yields a typed event stream with real-time token chunks.
   */
  public async *executeWorkflow(
    graph: GraphInput,
    options: WorkflowRunOptions = {},
  ): AsyncGenerator<ExecutionEvent> {
    const startTime = Date.now();
    this.abortController = new AbortController();
    const signal = options.signal ?? this.abortController.signal;

    // 1. Pre-flight topology validation
    const validation = this.validateGraph(graph);
    if (!validation.valid) {
      yield {
        type: 'WORKFLOW_ERROR',
        payload: {
          error: `Graph validation failed: ${validation.errors.join('; ')}`,
          timestamp: Date.now(),
        },
      };
      return;
    }

    let executionLayers: string[][];
    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));

    // Graph topology adjacency for dynamic conditional routing & skipping
    const incomingEdgesMap = new Map<string, WorkflowEdge[]>();
    const outgoingEdgesMap = new Map<string, WorkflowEdge[]>();
    for (const node of graph.nodes) {
      incomingEdgesMap.set(node.id, []);
      outgoingEdgesMap.set(node.id, []);
    }
    for (const edge of graph.edges) {
      incomingEdgesMap.get(edge.target)?.push(edge);
      outgoingEdgesMap.get(edge.source)?.push(edge);
    }

    const skippedNodes = new Set<string>();
    const nodeActiveBranch = new Map<string, string>(); // conditionNodeId -> activeBranch handle

    // Execution context: maps nodeId → resolved output bag
    const context: Record<string, Record<string, unknown>> = {};
    const reexecutedNodes = new Set<string>();
    const nodeStatesMap: Record<string, NodeCheckpointState> = {};

    const workflowId = options.workflowId || 'browser-run';
    const workflowTitle = options.workflowTitle || 'Untitled Workflow';
    const triggerMode = options.triggerMode || 'manual';

    // 1.1 In resumeFromNodeId mode, pre-hydrate context & node states from persistent checkpoint
    if (options.resumeFromNodeId) {
      let loadedCheckpoint: DAGCheckpoint | null = null;
      if (options.checkpointId) {
        loadedCheckpoint = await indexedDb.getCheckpointById(options.checkpointId);
      }
      if (!loadedCheckpoint && options.workflowId) {
        loadedCheckpoint = await indexedDb.getLatestCheckpoint(options.workflowId);
      }
      if (loadedCheckpoint?.contextBag) {
        for (const [k, v] of Object.entries(loadedCheckpoint.contextBag)) {
          if (v && typeof v === 'object') {
            context[k] = v;
          }
        }
      }
      if (loadedCheckpoint?.nodeStates) {
        for (const [k, v] of Object.entries(loadedCheckpoint.nodeStates)) {
          if (v) {
            nodeStatesMap[k] = structuredClone(v);
          }
        }
      }
    }

    // In legacy resume or checkpoint resume, merge any cached node.data.outputs from memory
    if (options.resumeFromExisting || options.resumeFromNodeId) {
      for (const node of graph.nodes) {
        if (node.data?.outputs && typeof node.data.outputs === 'object') {
          context[node.id] = (node.data.outputs as Record<string, unknown>) || context[node.id];
        }
      }
    }

    if (options.inputs) {
      context['global_input'] = options.inputs;
    }

    // 1.2 Kahn graph pruning for resumeFromNodeId
    let prunedNodeIds: Set<string> | null = null;

    if (options.resumeFromNodeId) {
      const targetNodeId = options.resumeFromNodeId;
      const initialAncestors = computeAncestors(targetNodeId, graph);
      logger.detailed(
        'WorkflowEngine',
        `断点续跑前置检查: 节点 [${targetNodeId}] 识别到 ${initialAncestors.size} 个前序祖先节点`,
        { targetNodeId, ancestorCount: initialAncestors.size },
        targetNodeId,
      );

      const targetNodesToRun = new Set<string>([targetNodeId]);
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const tId of targetNodesToRun) {
          const incoming = incomingEdgesMap.get(tId) || [];
          for (const edge of incoming) {
            const pId = edge.source;
            const predNode = graph.nodes.find((n) => n.id === pId);
            const isNonCacheable = (predNode?.data?.type || predNode?.type) === 'memory';
            const hasCachedOutput =
              !isNonCacheable && context[pId] && Object.keys(context[pId]).length > 0;
            if (!hasCachedOutput && !targetNodesToRun.has(pId)) {
              targetNodesToRun.add(pId);
              expanded = true;
            }
          }
        }
      }

      const targetDescendants = computeDescendants(targetNodesToRun, graph);
      prunedNodeIds = new Set<string>([...targetNodesToRun, ...targetDescendants]);

      const prunedNodes = graph.nodes.filter((n) => prunedNodeIds!.has(n.id));
      const prunedEdges = graph.edges.filter(
        (e) => prunedNodeIds!.has(e.source) && prunedNodeIds!.has(e.target),
      );
      const prunedSort = topologicalSort({ nodes: prunedNodes, edges: prunedEdges });
      executionLayers = prunedSort.executionLayers;

      // Register cached outputs for all ancestor / non-pruned nodes
      for (const node of graph.nodes) {
        const isNonCacheable = (node.data?.type || node.type) === 'memory';
        if (!isNonCacheable && !prunedNodeIds.has(node.id) && context[node.id]) {
          const existing = nodeStatesMap[node.id];
          nodeStatesMap[node.id] = {
            nodeId: node.id,
            nodeType: existing?.nodeType || node.data?.type || node.type || 'unknown',
            status: 'cached',
            outputsSnapshot: structuredClone(context[node.id]),
            durationMs: 0,
            tokensUsed: { prompt: 0, completion: 0, total: 0 },
            configHash: computeNodeConfigHash(node),
            completedAt: Date.now(),
          };
        }
      }

      logger.summary(
        'WorkflowEngine',
        `断点续跑已激活: 从节点 [${targetNodeId}] 续跑，重算 ${prunedNodeIds.size} 个节点，复用 ${graph.nodes.length - prunedNodeIds.size} 个祖先输出`,
        { targetNodeId, prunedCount: prunedNodeIds.size, cachedCount: graph.nodes.length - prunedNodeIds.size },
      );
    } else {
      const fullSort = topologicalSort(graph);
      executionLayers = fullSort.executionLayers;
    }

    logger.summary(
      'WorkflowEngine',
      `工作流开始执行 (共 ${graph.nodes.length} 个节点, 划分 ${executionLayers.length} 个并行波次)`,
      { totalNodes: graph.nodes.length, layersCount: executionLayers.length },
    );

    const tracer = new TelemetryTracer({
      workflowId,
      workflowTitle,
      triggerMode,
    });

    yield {
      type: 'WORKFLOW_START',
      payload: {
        graphId: 'browser-run',
        timestamp: startTime,
        totalNodes: graph.nodes.length,
      },
    };

    // Emit instant NODE_COMPLETE events for cached ancestor nodes in resume mode
    if (prunedNodeIds) {
      for (const node of graph.nodes) {
        if (!prunedNodeIds.has(node.id) && context[node.id]) {
          yield {
            type: 'NODE_COMPLETE',
            payload: {
              nodeId: node.id,
              output: context[node.id]!,
              durationMs: 0,
            },
          };
        }
      }
    }

    let currentLayerIndex = 0;
    let lastFailedNodeId: string | null = null;

    try {
      // 2. Layer-by-layer parallel execution
      for (let layerIdx = 0; layerIdx < executionLayers.length; layerIdx++) {
        currentLayerIndex = layerIdx;
        const layer = executionLayers[layerIdx]!;
        if (signal.aborted) {
          throw new Error('Workflow execution aborted by user.');
        }

        const waveSpan = tracer.startWaveSpan(layerIdx);

        logger.detailed(
          'WorkflowEngine',
          `执行第 ${layerIdx + 1}/${executionLayers.length} 波次并行节点: [${layer.join(', ')}]`,
          { layerIndex: layerIdx, nodes: layer },
        );

        const eventQueue = new AsyncEventQueue<ExecutionEvent>();

        // Start executing all nodes in current layer with controlled concurrency
        const layerNodes = layer
          .map((nodeId) => nodeMap.get(nodeId))
          .filter((n): n is WorkflowNode => n !== undefined);

        const maxConcurrency = Math.max(
          1,
          Math.min(options.maxConcurrency || RUNTIME_DEFAULTS.MAX_LAYER_CONCURRENCY, 50),
        );

        const executeSingleLayerNode = async (node: WorkflowNode): Promise<InternalNodeResult> => {
              // ── Dynamic Branch Skipping Evaluation ────────────────────────
              const incoming = incomingEdgesMap.get(node.id) || [];
              let shouldSkip = skippedNodes.has(node.id);

              if (!shouldSkip && incoming.length > 0) {
                if (node.data.type === 'aggregator') {
                  // Aggregator node runs if at least one incoming edge is NOT skipped
                  const hasActiveIncoming = incoming.some((edge) => {
                    if (skippedNodes.has(edge.source)) return false;
                    const srcNode = nodeMap.get(edge.source);
                    if (
                      srcNode &&
                      (srcNode.data.type === 'condition' || srcNode.type === 'condition')
                    ) {
                      const activeBranch = nodeActiveBranch.get(edge.source);
                      if (activeBranch && edge.sourceHandle && edge.sourceHandle !== activeBranch) {
                        return false;
                      }
                    }
                    return true;
                  });
                  if (!hasActiveIncoming) {
                    shouldSkip = true;
                  }
                } else {
                  // Normal node: if any incoming edge is inactive or comes from a skipped node, skip it
                  const isAnyIncomingInactive = incoming.some((edge) => {
                    if (skippedNodes.has(edge.source)) return true;
                    const srcNode = nodeMap.get(edge.source);
                    if (
                      srcNode &&
                      (srcNode.data.type === 'condition' || srcNode.type === 'condition')
                    ) {
                      const activeBranch = nodeActiveBranch.get(edge.source);
                      if (activeBranch && edge.sourceHandle && edge.sourceHandle !== activeBranch) {
                        return true;
                      }
                    }
                    return false;
                  });
                  if (isAnyIncomingInactive) {
                    shouldSkip = true;
                  }
                }
              }

              if (shouldSkip) {
                skippedNodes.add(node.id);
                logger.detailed(
                  'WorkflowEngine',
                  `节点 [${node.id}] (${node.data.label}) 分支未满足条件，跳过执行`,
                  { nodeType: node.data.type },
                  node.id,
                );

                eventQueue.push({
                  type: 'NODE_SKIPPED',
                  payload: {
                    nodeId: node.id,
                    reason: 'Condition branch not matched or upstream node was skipped',
                  },
                });

                return {
                  nodeId: node.id,
                  status: 'success' as const,
                  output: {},
                  durationMs: 0,
                };
              }

              // In resume mode, reuse cached outputs if node was already successful, has outputs,
              // is not an explicit target, not in error, and none of its incoming parents were re-executed.
              if (options.resumeFromExisting) {
                const isExplicitTarget = options.targetNodeIds
                  ? options.targetNodeIds.includes(node.id)
                  : false;
                const isErrorStatus = node.data.status === 'error';
                const hasReexecutedParent = incoming.some((edge) => reexecutedNodes.has(edge.source));
                const isNonCacheable = (node.data?.type || node.type) === 'memory';
                const hasValidCachedOutput =
                  !isNonCacheable &&
                  node.data.status === 'success' &&
                  node.data.outputs &&
                  Object.keys(node.data.outputs).length > 0;

                if (hasValidCachedOutput && !isExplicitTarget && !isErrorStatus && !hasReexecutedParent) {
                  logger.detailed(
                    'WorkflowEngine',
                    `节点 [${node.id}] (${node.data.label}) 复用已缓存的执行结果，跳过重跑`,
                    { nodeType: node.data.type },
                    node.id,
                  );
                  context[node.id] = (node.data.outputs as Record<string, unknown>) || {};
                  return {
                    nodeId: node.id,
                    status: 'success' as const,
                    output: context[node.id]!,
                    durationMs: 0,
                  };
                }
              }

              logger.detailed(
                'WorkflowEngine',
                `节点 [${node.id}] (${node.data.label}) 开始运行`,
                { nodeType: node.data.type, inputsKeys: Object.keys(node.data.inputs || {}) },
                node.id,
              );

              logger.dev(
                'WorkflowEngine',
                `节点 [${node.id}] 原始输入入参`,
                { inputs: node.data.inputs },
                undefined,
                node.id,
              );

              eventQueue.push({
                type: 'NODE_START',
                payload: {
                  nodeId: node.id,
                  nodeType: node.data.type,
                  timestamp: Date.now(),
                  inputs: node.data.inputs || {},
                },
              });

              const sanitizedInputs = (node.data.inputs ? { ...node.data.inputs } : {}) as Record<string, unknown>;
              tracer.startNodeSpan(
                node.id,
                node.data.label || node.id,
                node.data.type,
                sanitizedInputs,
                waveSpan.spanId,
              );

              const result = await this.executeNodeInternal(
                node,
                context,
                signal,
                (chunk) => {
                  eventQueue.push({
                    type: 'NODE_CHUNK',
                    payload: {
                      nodeId: node.id,
                      delta: chunk.delta,
                      fullContent: chunk.fullContent,
                      reasoningDelta: chunk.reasoningDelta,
                      fullReasoning: chunk.fullReasoning,
                    },
                  });
                },
                options,
                incoming,
                skippedNodes,
                nodeMap,
              );

              if (result.status === 'error') {
                lastFailedNodeId = result.nodeId;
                nodeStatesMap[result.nodeId] = {
                  nodeId: result.nodeId,
                  nodeType: node.data?.type || node.type || 'unknown',
                  status: 'error',
                  inputsSnapshot: structuredClone(sanitizedInputs),
                  errorMessage: result.error,
                  durationMs: result.durationMs,
                  configHash: computeNodeConfigHash(node),
                  completedAt: Date.now(),
                };

                logger.error(
                  'WorkflowEngine',
                  `节点 [${node.id}] 执行失败: ${result.error}`,
                  result.error,
                  undefined,
                  node.id,
                );

                tracer.endNodeSpan(
                  result.nodeId,
                  'error',
                  { error: result.error ?? 'Unknown error' },
                  { error: result.error },
                );

                eventQueue.push({
                  type: 'NODE_ERROR',
                  payload: {
                    nodeId: result.nodeId,
                    error: result.error ?? 'Unknown error',
                    durationMs: result.durationMs,
                  },
                });
              } else {
                context[result.nodeId] = result.output;
                reexecutedNodes.add(result.nodeId);
                nodeStatesMap[result.nodeId] = {
                  nodeId: result.nodeId,
                  nodeType: node.data?.type || node.type || 'unknown',
                  status: 'success',
                  inputsSnapshot: structuredClone(sanitizedInputs),
                  outputsSnapshot: structuredClone(result.output),
                  durationMs: result.durationMs,
                  tokensUsed: result.tokens,
                  configHash: computeNodeConfigHash(node),
                  completedAt: Date.now(),
                };

                // If condition node, record active branch handle
                if (node.data.type === 'condition' || node.type === 'condition') {
                  const activeBranch = (result.output['activeBranch'] as string) || 'else';
                  nodeActiveBranch.set(node.id, activeBranch);
                  logger.detailed(
                    'WorkflowEngine',
                    `条件分支节点 [${node.id}] 激活分支: "${activeBranch}"`,
                    { activeBranch, result: result.output },
                    node.id,
                  );
                }

                if (result.ttftMs !== undefined) {
                  tracer.recordTTFT(result.nodeId, result.ttftMs);
                }
                const nodeCost = result.tokens && result.model
                  ? estimateTokenCostUSD(result.tokens, result.model)
                  : undefined;

                tracer.endNodeSpan(
                  result.nodeId,
                  'success',
                  result.output,
                  {
                    tokens: result.tokens,
                    model: result.model,
                    costUSD: nodeCost,
                  },
                );

                logger.summary(
                  'WorkflowEngine',
                  `节点 [${node.id}] 执行成功 [${result.durationMs}ms]`,
                  { durationMs: result.durationMs },
                  node.id,
                  'node',
                  result.durationMs,
                );

                logger.dev(
                  'WorkflowEngine',
                  `节点 [${node.id}] 产出结果`,
                  { outputs: result.output },
                  undefined,
                  node.id,
                  'node',
                  result.durationMs,
                );

                eventQueue.push({
                  type: 'NODE_COMPLETE',
                  payload: {
                    nodeId: result.nodeId,
                    output: result.output,
                    durationMs: result.durationMs,
                  },
                });
              }

              return result;
        };

        const runLayerWithConcurrency = async (): Promise<InternalNodeResult[]> => {
          const results: InternalNodeResult[] = [];
          for (let i = 0; i < layerNodes.length; i += maxConcurrency) {
            if (signal.aborted) {
              throw new Error('Workflow execution aborted by user.');
            }
            const chunk = layerNodes.slice(i, i + maxConcurrency);
            const chunkResults = await Promise.all(chunk.map((node) => executeSingleLayerNode(node)));
            results.push(...chunkResults);
          }
          return results;
        };

        const layerExecutionPromise = runLayerWithConcurrency()
          .then((results) => {
            eventQueue.close();
            return results;
          })
          .catch((err) => {
            eventQueue.close();
            throw err;
          });

        // Yield events in real time as chunks and status updates arrive
        for await (const event of eventQueue) {
          yield event;
        }

        const layerResults = await layerExecutionPromise;
        tracer.endWaveSpan();

        // Checkpoint at each wave completion (Phase 4.10 / v0.4.10)
        const traceId = tracer.getTraceId();
        const waveChkId = `chk_${traceId}_wave_${layerIdx}`;
        const waveCheckpoint: DAGCheckpoint = {
          id: waveChkId,
          checkpointId: waveChkId,
          runId: `run_${startTime}_${traceId.slice(0, 8)}`,
          workflowId,
          timestamp: Date.now(),
          graphTopologyHash: computeGraphTopologyHash(graph),
          currentWaveIndex: layerIdx,
          totalWaves: executionLayers.length,
          isCompleted: false,
          failedNodeIds: layerResults.filter((r) => r.status === 'error').map((r) => r.nodeId),
          contextBag: structuredClone(context),
          nodeStates: structuredClone(nodeStatesMap),
        };
        try {
          await indexedDb.saveCheckpoint(waveCheckpoint, 5);
        } catch (saveErr) {
          logger.detailed('WorkflowEngine', 'Non-blocking wave checkpoint save failed', { error: String(saveErr) });
        }

        // Check if any node in this layer failed
        const failedResult = layerResults.find((r) => r.status === 'error');
        if (failedResult) {
          throw new Error(`Node ${failedResult.nodeId} failed: ${failedResult.error}`);
        }
      }

      const totalDuration = Date.now() - startTime;

      logger.summary('WorkflowEngine', `工作流全部执行成功 [总耗时 ${totalDuration}ms]`, {
        totalDurationMs: totalDuration,
      });

      const runRecord = tracer.completeTrace('success');
      try {
        await indexedDb.saveRunRecord(runRecord);
      } catch (saveErr) {
        logger.dev('WorkflowEngine', 'Failed to save run record to IndexedDB', { outputs: saveErr });
      }

      // Final success checkpoint
      const finalTraceId = tracer.getTraceId();
      const finalChkId = `chk_${finalTraceId}_final`;
      const finalCheckpoint: DAGCheckpoint = {
        id: finalChkId,
        checkpointId: finalChkId,
        runId: `run_${startTime}_${finalTraceId.slice(0, 8)}`,
        workflowId,
        timestamp: Date.now(),
        graphTopologyHash: computeGraphTopologyHash(graph),
        currentWaveIndex: executionLayers.length - 1,
        totalWaves: executionLayers.length,
        isCompleted: true,
        failedNodeIds: [],
        contextBag: structuredClone(context),
        nodeStates: structuredClone(nodeStatesMap),
      };
      try {
        await indexedDb.saveCheckpoint(finalCheckpoint, 5);
      } catch (saveErr) {
        logger.detailed('WorkflowEngine', 'Non-blocking final checkpoint save failed', { error: String(saveErr) });
      }

      // 3. Workflow Success
      yield {
        type: 'WORKFLOW_COMPLETE',
        payload: {
          outputs: context,
          totalDurationMs: totalDuration,
          timestamp: Date.now(),
          runRecord,
        },
      };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error('WorkflowEngine', `工作流执行中断: ${errMsg}`, err);

      const isCancelled = signal.aborted || errMsg.toLowerCase().includes('aborted');
      const runRecord = tracer.completeTrace(isCancelled ? 'cancelled' : 'error', errMsg);
      try {
        await indexedDb.saveRunRecord(runRecord);
      } catch (saveErr) {
        logger.dev('WorkflowEngine', 'Failed to save run record to IndexedDB', { outputs: saveErr });
      }

      // Error checkpoint
      const errTraceId = tracer.getTraceId();
      const errChkId = `chk_${errTraceId}_err`;
      const errorCheckpoint: DAGCheckpoint = {
        id: errChkId,
        checkpointId: errChkId,
        runId: `run_${startTime}_${errTraceId.slice(0, 8)}`,
        workflowId,
        timestamp: Date.now(),
        graphTopologyHash: computeGraphTopologyHash(graph),
        currentWaveIndex: currentLayerIndex,
        totalWaves: executionLayers.length,
        isCompleted: false,
        failedNodeIds: lastFailedNodeId ? [lastFailedNodeId] : [],
        contextBag: structuredClone(context),
        nodeStates: structuredClone(nodeStatesMap),
      };
      try {
        await indexedDb.saveCheckpoint(errorCheckpoint, 5);
      } catch (saveErr) {
        logger.detailed('WorkflowEngine', 'Non-blocking error checkpoint save failed', { error: String(saveErr) });
      }

      yield {
        type: 'WORKFLOW_ERROR',
        payload: {
          error: errMsg,
          timestamp: Date.now(),
          runRecord,
        },
      };
    }
  }

  /**
   * Executes a single node in-place, reading cached outputs from upstream parents
   * in the workflow graph without restarting previous steps (PRD-012 Section 4.5).
   */
  public async *executeSingleNode(
    graph: GraphInput,
    nodeId: string,
    options: WorkflowRunOptions = {},
  ): AsyncGenerator<ExecutionEvent> {
    const singleNodeOptions: WorkflowRunOptions = {
      ...options,
      isNodeTest: options.isNodeTest ?? true,
      enableNodeSimulation: options.enableNodeSimulation ?? true,
    };

    if (singleNodeOptions.resumeDownstream) {
      for await (const event of this.executeWorkflow(graph, {
        ...singleNodeOptions,
        resumeFromExisting: true,
        targetNodeIds: [nodeId],
      })) {
        yield event;
      }
      return;
    }

    const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    const targetNode = nodeMap.get(nodeId);
    if (!targetNode) {
      yield {
        type: 'NODE_ERROR',
        payload: {
          nodeId,
          error: `Node ${nodeId} not found in graph`,
          durationMs: 0,
        },
      };
      return;
    }

    this.abortController = new AbortController();
    const signal = options.signal ?? this.abortController.signal;

    // Build context from cached outputs of other nodes in the graph
    const context: Record<string, Record<string, unknown>> = {};
    for (const node of graph.nodes) {
      if (node.data?.outputs && typeof node.data.outputs === 'object') {
        context[node.id] = node.data.outputs as Record<string, unknown>;
      }
    }
    if (options.inputs) {
      context['global_input'] = options.inputs;
    }

    const incomingEdges = graph.edges.filter((e) => e.target === nodeId);
    const skippedNodes = new Set<string>();

    logger.summary(
      'WorkflowEngine',
      `单节点就地重试启动: [${targetNode.id}] (${targetNode.data.label})`,
      { nodeId, nodeType: targetNode.data.type },
    );

    yield {
      type: 'NODE_START',
      payload: {
        nodeId: targetNode.id,
        nodeType: targetNode.data.type,
        timestamp: Date.now(),
        inputs: targetNode.data.inputs || {},
      },
    };

    const eventQueue = new AsyncEventQueue<ExecutionEvent>();

    const executionPromise = (async () => {
      try {
        const result = await this.executeNodeInternal(
          targetNode,
          context,
          signal,
          (chunk) => {
            eventQueue.push({
              type: 'NODE_CHUNK',
              payload: {
                nodeId: targetNode.id,
                delta: chunk.delta,
                fullContent: chunk.fullContent,
                reasoningDelta: chunk.reasoningDelta,
                fullReasoning: chunk.fullReasoning,
              },
            });
          },
          singleNodeOptions,
          incomingEdges,
          skippedNodes,
          nodeMap,
        );

        if (result.status === 'error') {
          eventQueue.push({
            type: 'NODE_ERROR',
            payload: {
              nodeId: result.nodeId,
              error: result.error ?? 'Unknown error',
              durationMs: result.durationMs,
            },
          });
        } else {
          eventQueue.push({
            type: 'NODE_COMPLETE',
            payload: {
              nodeId: result.nodeId,
              output: result.output,
              durationMs: result.durationMs,
            },
          });
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        eventQueue.push({
          type: 'NODE_ERROR',
          payload: {
            nodeId: targetNode.id,
            error: errMsg,
            durationMs: 0,
          },
        });
      } finally {
        eventQueue.close();
      }
    })();

    for await (const event of eventQueue) {
      yield event;
    }

    await executionPromise;
  }

  // ───────────────────────────────────────────────────────────────────────
  // Single-node executor (Real LLM / Code / Prompt / Input / Output)
  // ───────────────────────────────────────────────────────────────────────

  private async executeNodeInternal(
    node: WorkflowNode,
    context: Record<string, Record<string, unknown>>,
    signal: AbortSignal,
    onChunk?: (chunk: {
      delta: string;
      fullContent: string;
      reasoningDelta?: string;
      fullReasoning?: string;
    }) => void,
    options?: WorkflowRunOptions,
    incomingEdges: WorkflowEdge[] = [],
    skippedNodes: Set<string> = new Set(),
    nodeMap?: Map<string, WorkflowNode>,
  ): Promise<InternalNodeResult> {
    const start = Date.now();
    let capturedTtftMs: number | undefined = undefined;

    try {
      if (signal.aborted) {
        throw new Error('Workflow execution aborted by user.');
      }

      // Explicitly simulated node failure for error bubbling tests
      if (node.data.config?.['simulateError'] || node.data.config?.['throwError']) {
        const errorMsg = String(
          node.data.config?.['errorMessage'] ?? `Node ${node.id} execution failed intentionally.`,
        );
        throw new Error(errorMsg);
      }

      const resolvedInputs = {
        ...(options?.inputs || {}),
        ...resolveObjectVariables(
          node.data.inputs as Record<string, string>,
          context,
        ),
      };
      const nodeType: NodeType = node.data.type ?? (node.type as NodeType);
      const customDelay =
        typeof node.data.config?.['delayMs'] === 'number'
          ? (node.data.config['delayMs'] as number)
          : null;

      let output: Record<string, unknown> = {};

      const modularExecutor = NODE_EXECUTORS[nodeType];
      if (modularExecutor) {
        output = await modularExecutor.execute({
          node,
          resolvedInputs,
          context,
          signal,
          onChunk,
          options,
          nodeMap,
          incomingEdges,
          skippedNodes,
          settings: this.resolveSettings(options),
          knowledge: this.resolveKnowledgeAdapter(options),
        });
      } else {
        switch (nodeType) {

        case 'llm': {
          // Extract prompt content from resolved inputs
          const userPrompt =
            typeof resolvedInputs['prompt'] === 'string'
              ? (resolvedInputs['prompt'] as string)
              : typeof resolvedInputs['promptText'] === 'string'
                ? (resolvedInputs['promptText'] as string)
                : typeof resolvedInputs['template'] === 'string'
                  ? (resolvedInputs['template'] as string)
                  : JSON.stringify(resolvedInputs);

          const systemPrompt =
            typeof node.data.config?.['systemPrompt'] === 'string' &&
            node.data.config['systemPrompt'].trim().length > 0
              ? (node.data.config['systemPrompt'] as string)
              : undefined;

          const configuredModel = node.data.config?.['model'] as string | undefined;
          const temperature =
            typeof node.data.config?.['temperature'] === 'number'
              ? (node.data.config['temperature'] as number)
              : 0.7;

          const nodeConfig = (node.data.config || {}) as LLMNodeConfig;
          const responseFormatConfig = nodeConfig.responseFormat;
          const rawSchemaConfig =
            nodeConfig.zodSchemaConfig ?? nodeConfig.zodSchema ?? nodeConfig.schema;
          const schema = resolveZodSchema(rawSchemaConfig);
          const maxSelfHealingRetries =
            typeof nodeConfig.maxSelfHealingRetries === 'number'
              ? nodeConfig.maxSelfHealingRetries
              : 2;

          const hasStructuredOutput = Boolean(
            (responseFormatConfig && responseFormatConfig !== 'none') || schema,
          );

          // Retrieve active provider settings via IoC helper
          const settings = this.resolveSettings(options);

          const isValidationOnly = Boolean(options?.skipLLM || options?.validationOnly);

          // Node-level simulation (mock/fault injection) is ONLY active if:
          // 1. Explicitly enabled via run options (node testbench or single node test), OR
          // 2. The entire workflow is in validation / dry-run mode (skipLLM / validationOnly), OR
          // 3. The active provider is 'mock' or no API key is available (offline fallback).
          // When executing a full workflow from the top-right "运行工作流" button with a real provider,
          // node simulation settings MUST NOT hijack the execution; live API calls must be made.
          const isNodeTestRun = Boolean(options?.isNodeTest || options?.enableNodeSimulation);
          const allowNodeSimulation =
            isNodeTestRun ||
            isValidationOnly ||
            settings.provider === 'mock' ||
            (!settings.hasKey && settings.provider !== 'ollama');

          const isHybridMode =
            allowNodeSimulation &&
            nodeConfig.simulationMode !== 'live_api' &&
            Boolean(
              nodeConfig.simulationMode === 'mock_first_round_then_real' ||
                nodeConfig.mockFirstRoundOnly,
            );

          const isPureOfflineMock =
            allowNodeSimulation &&
            nodeConfig.simulationMode !== 'live_api' &&
            Boolean(
              nodeConfig.simulationMode === 'offline_mock' ||
                (!isHybridMode && (nodeConfig.forceSimulation || nodeConfig.testScenario)),
            );

          const canCallRealLLM =
            (settings.hasKey || settings.provider === 'ollama') && !isValidationOnly;
          const shouldRunRealLLM = canCallRealLLM && (!isPureOfflineMock || isHybridMode);

          if (shouldRunRealLLM) {
            // REAL LLM CALL (Google Gemini / DeepSeek / OpenAI / Ollama / Custom) or HYBRID INJECTION
            const messages: ChatMessage[] = [];
            if (systemPrompt) {
              messages.push({ role: 'system', content: systemPrompt });
            }
            messages.push({ role: 'user', content: userPrompt });

            const targetModel = resolveTargetModel(
              configuredModel,
              settings.provider,
              settings.availableModels,
              settings.model,
            );

            const llmCallStart = Date.now();
            let firstChunkReceived = false;

            const modelRoutingConfig = nodeConfig.modelRouting;
            const isRoutingActive = Boolean(modelRoutingConfig?.enabled);

            if (hasStructuredOutput && isRoutingActive) {
              const routingRes = await executeWithModelRouting(
                async (req) => {
                  logger.summary(
                    'WorkflowEngine',
                    `[模型级联路由] 节点 "${node.id}" (${node.data.label}) 调用 ${req.modelTier}: ${req.targetModel}...`,
                    { tier: req.modelTier, model: req.targetModel },
                    node.id,
                  );

                  let callBaseUrl = settings.baseUrl;
                  let callApiKey = settings.apiKey;

                  // Cross-provider dynamic resolution for Google Gemini models
                  if (req.targetModel.toLowerCase().includes('gemini') && settings.provider !== 'google') {
                    if (typeof window !== 'undefined') {
                      try {
                        const googleConfig = useSettingsStore.getState().providers['google'];
                        if (googleConfig && googleConfig.apiKey) {
                          callBaseUrl = googleConfig.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai';
                          callApiKey = googleConfig.apiKey;
                        }
                      } catch {
                        // fallback to ambient settings
                      }
                    }
                  }

                  return streamChatCompletion(
                    {
                      baseUrl: callBaseUrl,
                      apiKey: callApiKey,
                      model: req.targetModel,
                      messages: req.messages || messages,
                      temperature,
                      signal,
                      response_format: req.response_format,
                    },
                    {
                      onChunk: (chunk) => {
                        if (!firstChunkReceived) {
                          firstChunkReceived = true;
                          capturedTtftMs = Date.now() - llmCallStart;
                        }
                        if (onChunk) {
                          onChunk(chunk);
                        }
                      },
                    },
                  );
                },
                messages,
                {
                  routingConfig: modelRoutingConfig,
                  schema,
                  responseFormat: responseFormatConfig,
                  provider: settings.provider,
                  configuredModel: targetModel,
                  signal,
                  userPrompt,
                },
              );

              const parsedObject =
                routingRes.data && typeof routingRes.data === 'object'
                  ? (routingRes.data as Record<string, unknown>)
                  : {};

              if (routingRes.success) {
                output = {
                  response: routingRes.raw,
                  parsed: routingRes.data,
                  ...parsedObject,
                  ...(routingRes.reasoning ? { reasoning: routingRes.reasoning } : {}),
                  usage: routingRes.usage,
                  model: routingRes.routedModel,
                  modelTier: routingRes.modelTier,
                  routedModel: routingRes.routedModel,
                  escalated: routingRes.escalated,
                  escalationReason: routingRes.escalationReason,
                  costSavingsRatio: routingRes.costSavingsRatio,
                  finishReason: routingRes.finishReason || 'stop',
                  selfHealingAttempts: routingRes.totalAttempts,
                  selfHealingTrace: routingRes.trace,
                  routingTrace: routingRes.routingTrace,
                };
              } else {
                output = {
                  _validationFailed: true,
                  errors: routingRes.errors || [],
                  raw: routingRes.raw,
                  fallbackReason: 'max_retries_exceeded',
                  response: routingRes.raw,
                  ...(routingRes.reasoning ? { reasoning: routingRes.reasoning } : {}),
                  usage: routingRes.usage,
                  model: routingRes.routedModel,
                  modelTier: routingRes.modelTier,
                  routedModel: routingRes.routedModel,
                  escalated: routingRes.escalated,
                  escalationReason: routingRes.escalationReason,
                  costSavingsRatio: routingRes.costSavingsRatio,
                  finishReason: routingRes.finishReason || 'stop',
                  selfHealingAttempts: routingRes.totalAttempts,
                  selfHealingTrace: routingRes.trace,
                  routingTrace: routingRes.routingTrace,
                };
              }
            } else if (hasStructuredOutput) {
              let callAttemptIndex = 0;

              // Execute with L1 capability negotiation, L2 semantic validation, and self-healing state machine
              const healingRes = await executeWithSelfHealing(
                async (overrides) => {
                  const currentAttempt = callAttemptIndex++;
                  const isRound1 = currentAttempt === 0;

                  if (isHybridMode && isRound1) {
                    const mockResp = nodeConfig.simulationResponses?.[0] ?? '';
                    const finishReason =
                      (nodeConfig.simulationFinishReasons?.[0] as string) || 'stop';

                    if (onChunk) {
                      onChunk({ delta: mockResp, fullContent: mockResp });
                    }

                    logger.summary(
                      'WorkflowEngine',
                      `[首轮故障注入] 节点 "${node.id}" (${node.data.label}) 第 1 轮采用用户注入的模拟返回值，触发 L1/L2 语义校验...`,
                      { round: 1, mockLength: mockResp.length },
                      node.id,
                    );

                    return {
                      response: mockResp,
                      usage: { prompt: 40, completion: 20, total: 60 },
                      finishReason,
                      durationMs: 30,
                    };
                  }

                  // Round 2+ (or full real API mode): call REAL LLM!
                  logger.summary(
                    'WorkflowEngine',
                    `[真实大模型自愈接管] 节点 "${node.id}" (${node.data.label}) 第 ${currentAttempt + 1} 轮自愈纠偏调用真实大模型: ${targetModel}...`,
                    { round: currentAttempt + 1, provider: settings.provider, model: targetModel },
                    node.id,
                  );

                  return streamChatCompletion(
                    {
                      baseUrl: settings.baseUrl,
                      apiKey: settings.apiKey,
                      model: targetModel,
                      messages: overrides.messages || messages,
                      temperature,
                      signal,
                      response_format: overrides.response_format,
                    },
                    {
                      onChunk: (chunk) => {
                        if (!firstChunkReceived) {
                          firstChunkReceived = true;
                          capturedTtftMs = Date.now() - llmCallStart;
                        }
                        if (onChunk) {
                          onChunk(chunk);
                        }
                      },
                    },
                  );
                },
                messages,
                {
                  maxRetries: maxSelfHealingRetries,
                  schema,
                  responseFormat: responseFormatConfig,
                  provider: settings.provider,
                  model: targetModel,
                  signal,
                  onAttempt: (attemptIndex, isRetry, errs) => {
                    if (isRetry) {
                      logger.warn(
                        'WorkflowEngine',
                        `[LLM Self-Healing] Node "${node.id}" (${node.data.label}) running retry ${attemptIndex}/${maxSelfHealingRetries}...`,
                        { errorCount: errs?.length, errors: errs as unknown as Record<string, unknown> },
                        node.id,
                      );
                    }
                  },
                },
              );

              if (healingRes.success) {
                const parsedObject =
                  healingRes.data && typeof healingRes.data === 'object'
                    ? (healingRes.data as Record<string, unknown>)
                    : {};

                output = {
                  response: healingRes.raw,
                  parsed: healingRes.data,
                  ...parsedObject,
                  ...(healingRes.reasoning ? { reasoning: healingRes.reasoning } : {}),
                  usage: healingRes.usage,
                  model: targetModel,
                  finishReason: healingRes.finishReason || 'stop',
                  selfHealingAttempts: healingRes.totalAttempts,
                  selfHealingTrace: healingRes.trace,
                };
              } else {
                // Graceful degradation: NEVER throw! Output { _validationFailed: true, errors, raw }
                output = {
                  _validationFailed: true,
                  errors: healingRes.errors || [],
                  raw: healingRes.raw,
                  fallbackReason: healingRes.fallbackReason || 'max_retries_exceeded',
                  response: healingRes.raw,
                  ...(healingRes.reasoning ? { reasoning: healingRes.reasoning } : {}),
                  usage: healingRes.usage,
                  model: targetModel,
                  finishReason: healingRes.finishReason || 'stop',
                  selfHealingAttempts: healingRes.totalAttempts,
                  selfHealingTrace: healingRes.trace,
                };
              }
            } else {
              // Standard unconstrained text output
              const llmResult = await streamChatCompletion(
                {
                  baseUrl: settings.baseUrl,
                  apiKey: settings.apiKey,
                  model: targetModel,
                  messages,
                  temperature,
                  signal,
                },
                {
                  onChunk: (chunk) => {
                    if (!firstChunkReceived) {
                      firstChunkReceived = true;
                      capturedTtftMs = Date.now() - llmCallStart;
                    }
                    if (onChunk) {
                      onChunk(chunk);
                    }
                  },
                },
              );

              output = {
                response: llmResult.response,
                ...(llmResult.reasoning ? { reasoning: llmResult.reasoning } : {}),
                usage: llmResult.usage,
                model: targetModel,
                finishReason: llmResult.finishReason,
              };
            }
          } else {
            // MOCK / FLOW VALIDATION / SCENARIO TESTING MODE
            const delayMs = customDelay ?? 80;
            capturedTtftMs = delayMs;
            if (delayMs > 0) {
              await new Promise<void>((resolve, reject) => {
                if (signal.aborted) {
                  return reject(new Error('Workflow execution aborted by user.'));
                }
                const timer = setTimeout(() => resolve(), delayMs);
                const onAbort = () => {
                  clearTimeout(timer);
                  reject(new Error('Workflow execution aborted by user.'));
                };
                signal.addEventListener('abort', onAbort, { once: true });
              });
            }

            const shouldSimulateFailure = Boolean(
              node.data.config?.['mockValidationFail'] ||
                (options as Record<string, unknown> | undefined)?.['mockValidationFail'],
            );

            const testScenario = nodeConfig.testScenario;
            const scenarioResolver =
              options?.context?.scenarioResolver ?? BrowserWorkflowEngine.defaultScenarioResolver;
            const scenarioDef = testScenario && scenarioResolver ? scenarioResolver(testScenario) : undefined;

            const promptLower = userPrompt.toLowerCase();
            const labelLower = node.data.label.toLowerCase();
            const expectsJson =
              hasStructuredOutput ||
              Boolean(testScenario) ||
              promptLower.includes('json') ||
              labelLower.includes('intent') ||
              labelLower.includes('router') ||
              labelLower.includes('classifier') ||
              node.data.label.includes('意图') ||
              node.data.label.includes('分类');

            const hasCustomSimulation = Boolean(
              nodeConfig.simulationResponses && nodeConfig.simulationResponses.length > 0,
            );

            if (
              hasStructuredOutput ||
              (allowNodeSimulation && Boolean(testScenario)) ||
              (allowNodeSimulation && hasCustomSimulation && Boolean(schema))
            ) {
              // Run real executeWithSelfHealing state machine with simulated responses
              const simResponses =
                allowNodeSimulation &&
                nodeConfig.simulationResponses &&
                nodeConfig.simulationResponses.length > 0
                  ? nodeConfig.simulationResponses
                  : scenarioDef?.defaultResponses || [
                      shouldSimulateFailure
                        ? JSON.stringify({ intent: 'unknown_intent', urgency: 9, summary: '' })
                        : JSON.stringify(
                            {
                              intent: 'logistics_expedite',
                              urgency: 4,
                              requires_human: true,
                              summary: `[Flow Validation] Simulated intent classification for "${node.data.label}"`,
                            },
                            null,
                            2,
                          ),
                    ];

              const simFinishReasons =
                nodeConfig.simulationFinishReasons && nodeConfig.simulationFinishReasons.length > 0
                  ? nodeConfig.simulationFinishReasons
                  : scenarioDef?.defaultFinishReasons ||
                    (scenarioDef?.id === 'token_truncated' ? ['length'] : ['stop']);

              const simMessages: ChatMessage[] = [];
              if (systemPrompt) {
                simMessages.push({ role: 'system', content: systemPrompt });
              }
              simMessages.push({ role: 'user', content: userPrompt });

              let simAttempt = 0;
              const targetModel = configuredModel || settings.model || 'mock-validator';

              const healingRes = await executeWithSelfHealing(
                async () => {
                  const idx = Math.min(simAttempt, simResponses.length - 1);
                  const respText = simResponses[idx] ?? '';
                  const finishReason =
                    simFinishReasons[idx] ?? (scenarioDef?.id === 'token_truncated' ? 'length' : 'stop');
                  simAttempt++;

                  if (onChunk) {
                    onChunk({ delta: respText, fullContent: respText });
                  }

                  return {
                    response: respText,
                    usage: { prompt: 50 + idx * 20, completion: 30 + idx * 10, total: 80 + idx * 30 },
                    finishReason,
                    durationMs: 40 + idx * 20,
                  };
                },
                simMessages,
                {
                  maxRetries: maxSelfHealingRetries,
                  schema,
                  responseFormat: responseFormatConfig,
                  provider: settings.provider || 'openai',
                  model: targetModel,
                  signal,
                  onAttempt: (attemptIndex, isRetry, errs) => {
                    if (isRetry) {
                      logger.warn(
                        'WorkflowEngine',
                        `[LLM Self-Healing Lab] 节点 "${node.id}" (${node.data.label}) 执行第 ${attemptIndex} 次自愈重试...`,
                        { errorCount: errs?.length, errors: errs as unknown as Record<string, unknown> },
                        node.id,
                      );
                    }
                  },
                },
              );

              if (healingRes.success) {
                const parsedObject =
                  healingRes.data && typeof healingRes.data === 'object'
                    ? (healingRes.data as Record<string, unknown>)
                    : {};

                output = {
                  response: healingRes.raw,
                  parsed: healingRes.data,
                  ...parsedObject,
                  usage: healingRes.usage,
                  model: targetModel,
                  finishReason: healingRes.finishReason || 'stop',
                  selfHealingAttempts: healingRes.totalAttempts,
                  selfHealingTrace: healingRes.trace,
                };
              } else {
                output = {
                  _validationFailed: true,
                  errors: healingRes.errors || [],
                  raw: healingRes.raw,
                  fallbackReason: healingRes.fallbackReason || 'max_retries_exceeded',
                  response: healingRes.raw,
                  usage: healingRes.usage,
                  model: targetModel,
                  finishReason: healingRes.finishReason || 'stop',
                  selfHealingAttempts: healingRes.totalAttempts,
                  selfHealingTrace: healingRes.trace,
                };
              }
            } else {
              const userSimResponse = allowNodeSimulation
                ? nodeConfig.simulationResponses?.[0]
                : undefined;
              const mockText =
                userSimResponse !== undefined && userSimResponse.trim().length > 0
                  ? userSimResponse
                  : expectsJson
                    ? JSON.stringify(
                        {
                          intent: 'logistics_expedite',
                          urgency: 4,
                          requires_human: true,
                          summary: `[Flow Validation] Simulated intent classification for "${node.data.label}"`,
                        },
                        null,
                        2,
                      )
                    : `[Flow Validation] Simulated response for "${node.data.label}" (LLM model execution skipped for flow validation).`;

              if (onChunk) {
                onChunk({ delta: mockText, fullContent: mockText });
              }

              let parsedJson: unknown = undefined;
              try {
                parsedJson = JSON.parse(mockText);
              } catch {
                // not JSON
              }

              output = {
                response: mockText,
                ...(parsedJson && typeof parsedJson === 'object'
                  ? (parsedJson as Record<string, unknown>)
                  : {}),
                ...(parsedJson !== undefined ? { parsed: parsedJson } : {}),
                usage: { prompt: 50, completion: 50, total: 100 },
                finishReason:
                  (nodeConfig.simulationFinishReasons?.[0] as string) || 'stop',
                model: configuredModel || settings.model || 'mock-validator',
              };
            }
          }
          break;
        }

        case 'code': {
          const rawScript =
            (node.data.config?.['script'] as string) || (node.data.config?.['code'] as string);

          let result: unknown = null;
          let stdout = '';

          if (rawScript && rawScript.trim().length > 0) {
            try {
              const sandboxRes = await runSandboxedScript(rawScript, resolvedInputs, {
                timeoutMs: 5000,
              });
              result = sandboxRes.result;
              stdout = sandboxRes.stdout;
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              throw new Error(`[代码节点执行异常] 节点 "${node.data.label || node.id}": ${errMsg}`);
            }
          } else {
            result = resolvedInputs;
          }

          output = {
            result,
            stdout,
          };
          break;
        }

        case 'knowledge': {
          // Extract query from resolved inputs or config
          const query =
            typeof resolvedInputs['query'] === 'string' && resolvedInputs['query'].trim()
              ? (resolvedInputs['query'] as string)
              : typeof node.data.config?.['query'] === 'string'
                ? (node.data.config['query'] as string)
                : '';

          const kbId = (node.data.config?.['knowledgeBaseId'] as string) || '';
          const topK =
            typeof node.data.config?.['topK'] === 'number'
              ? (node.data.config['topK'] as number)
              : 3;
          const scoreThreshold =
            typeof node.data.config?.['scoreThreshold'] === 'number'
              ? (node.data.config['scoreThreshold'] as number)
              : 0.0;
          const searchMode =
            (node.data.config?.['searchMode'] as 'hybrid' | 'bm25' | 'vector') || 'hybrid';
          const bm25Weight =
            typeof node.data.config?.['bm25Weight'] === 'number'
              ? (node.data.config['bm25Weight'] as number)
              : 0.5;
          const vectorWeight =
            typeof node.data.config?.['vectorWeight'] === 'number'
              ? (node.data.config['vectorWeight'] as number)
              : 0.5;
          const rrfK =
            typeof node.data.config?.['rrfK'] === 'number'
              ? (node.data.config['rrfK'] as number)
              : 60;
          const strictRelevanceFloor =
            typeof node.data.config?.['strictRelevanceFloor'] === 'boolean'
              ? (node.data.config['strictRelevanceFloor'] as boolean)
              : undefined;
          const maxContextTokens =
            typeof node.data.config?.['maxContextTokens'] === 'number' &&
            node.data.config['maxContextTokens'] > 0
              ? Math.floor(node.data.config['maxContextTokens'] as number)
              : undefined;
          const preferNewest =
            typeof node.data.config?.['preferNewest'] === 'boolean'
              ? (node.data.config['preferNewest'] as boolean)
              : undefined;

          const settings = this.resolveSettings(options);
          const storageMode = settings.storageMode;
          const serverBaseUrl = settings.serverBaseUrl || 'http://localhost:8000';
          let contextStr = '';
          let recalledChunks: unknown[] = [];
          let vectorStatus: 'disabled' | 'active' | 'degraded' | undefined = undefined;
          let vectorError: string | undefined = undefined;
          let abstained: boolean | undefined = undefined;
          let abstainReason: 'empty_kb' | 'no_query_match' | 'below_relevance_floor' | undefined =
            undefined;
          let retrievalSummary:
            | {
                query_tokens: string[];
                total_active_chunks: number;
                bm25_hits: number;
                vector_hits: number;
                filtered_below_floor: number;
                omitted_by_budget: number;
                used_tokens: number;
                budget_tokens?: number;
                unused_tokens?: number;
              }
            | undefined = undefined;

          if (kbId) {
            // 1. If in server mode, try server retrieval endpoint
            if (storageMode === 'server' && !options?.skipLLM) {
              try {
                const res = await fetch(
                  `${serverBaseUrl}/api/v1/knowledge-bases/${kbId}/retrieve`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      query: query || 'knowledge query',
                      top_k: topK,
                      score_threshold: scoreThreshold,
                      search_mode: searchMode,
                      bm25_weight: bm25Weight,
                      vector_weight: vectorWeight,
                      rrf_k: rrfK,
                    }),
                    signal,
                  },
                );
                if (res.ok) {
                  const data = (await res.json()) as { context?: string; chunks?: unknown[] };
                  contextStr = data.context || '';
                  recalledChunks = data.chunks || [];
                }
              } catch (err) {
                logger.detailed(
                  'WorkflowEngine',
                  `Server knowledge retrieval failed, falling back to local adapter: ${err}`,
                  {},
                  node.id,
                );
              }
            }

            // 2. Client-side local retrieval (default LocalStorage mode or offline fallback)
            if (!contextStr) {
              try {
                const adapter = this.resolveKnowledgeAdapter(options);
                if (adapter) {
                  const embeddingConfig = node.data.config?.['embedding'] as
                    | {
                        enabled?: boolean;
                        provider?: 'siliconflow' | 'openai' | 'ollama' | 'custom';
                        model?: string;
                        dimension?: number;
                        baseUrl?: string;
                        apiKey?: string;
                      }
                    | undefined;

                  const isEmbeddingEnabled = Boolean(
                    embeddingConfig && embeddingConfig.enabled !== false && embeddingConfig.model,
                  );

                  const retrieved = await adapter.retrieve(kbId, query, topK, scoreThreshold, {
                    searchMode,
                    bm25Weight,
                    vectorWeight,
                    rrfK,
                    ...(strictRelevanceFloor !== undefined ? { strictRelevanceFloor } : {}),
                    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
                    ...(preferNewest !== undefined ? { preferNewest } : {}),
                    ...(isEmbeddingEnabled && embeddingConfig
                      ? {
                          embedding: {
                            provider: embeddingConfig.provider || 'siliconflow',
                            model: embeddingConfig.model || 'BAAI/bge-m3',
                            dimension: embeddingConfig.dimension,
                            baseUrl: embeddingConfig.baseUrl,
                            apiKey: embeddingConfig.apiKey,
                          },
                        }
                      : {}),
                    ...(node.data.config?.['rerank']
                      ? { rerank: node.data.config['rerank'] as KnowledgeRerankOptions }
                      : {}),
                  });
                  if (retrieved && retrieved.context) {
                    contextStr = retrieved.context;
                    recalledChunks = retrieved.chunks;
                  }
                  if (retrieved) {
                    vectorStatus = retrieved.vector_status;
                    vectorError = retrieved.vector_error;
                    abstained = retrieved.abstained;
                    abstainReason = retrieved.abstain_reason;
                    retrievalSummary = retrieved.retrieval_summary;
                  }
                }
              } catch (err) {
                logger.detailed(
                  'WorkflowEngine',
                  `Local knowledge retrieval failed: ${err}`,
                  {},
                  node.id,
                );
              }
            }
          }

          // Fallback context for offline test / mock validation when KB has no matching chunks.
          // Gated behind skipLLM: in production an empty recall must remain an empty recall.
          // Injecting fabricated context into the prompt is a hallucination vector.
          if (!contextStr && options?.skipLLM) {
            contextStr = `### [Document: manual.md (Similarity: 0.88)]\nQuery "${query || 'default'}" matched knowledge base context for RAG orchestration.`;
            recalledChunks = [
              {
                id: 'chunk-mock-1',
                doc_name: 'manual.md',
                content: `Query "${query || 'default'}" matched knowledge base context for RAG orchestration.`,
                similarity: 0.88,
                score: 0.88,
                search_mode: searchMode,
                dense_score: 0.88,
                bm25_score: 0,
                matched_terms: [],
              },
            ];
            abstained = false;
            abstainReason = undefined;
          }

          // Projected, secret-free rerank status for the rank-transition inspector.
          // The raw `rerank` config must NEVER be echoed here: it carries `apiKey`,
          // and node outputs are persisted to IndexedDB and exported via "Copy as JSON".
          // Downstream UI derives "degraded / airbag active" from
          // `rerank.enabled === true && no chunk carries rerank_score`.
          const rerankRequested = Boolean(
            (node.data.config?.['rerank'] as KnowledgeRerankOptions | undefined)?.enabled,
          );

          const finalAbstained = recalledChunks.length === 0 ? true : Boolean(abstained);
          const finalAbstainReason:
            | 'empty_kb'
            | 'no_query_match'
            | 'below_relevance_floor'
            | undefined = finalAbstained
            ? abstainReason ??
              (!kbId || retrievalSummary?.total_active_chunks === 0 ? 'empty_kb' : 'no_query_match')
            : undefined;

          output = {
            result: contextStr,
            context: contextStr,
            chunks: recalledChunks,
            query,
            searchMode,
            abstained: finalAbstained,
            ...(finalAbstainReason ? { abstain_reason: finalAbstainReason } : {}),
            ...(retrievalSummary ? { retrieval_summary: retrievalSummary } : {}),
            ...(vectorStatus ? { vector_status: vectorStatus } : {}),
            ...(vectorError ? { vector_error: vectorError } : {}),
            ...(rerankRequested ? { rerank: { enabled: true } } : {}),
          };
          break;
        }

        case 'condition': {
          const config = (node.data.config || {}) as unknown as ConditionNodeConfig;
          const conditions = config.conditions || [];
          const defaultBranch = config.defaultBranch || 'else';
          let matchedBranch = defaultBranch;
          let matchedRule: ConditionRule | null = null;
          const evaluatedConditions: Array<{
            rule: ConditionRule;
            matched: boolean;
            actualValue: unknown;
          }> = [];

          if (config.mode === 'expression') {
            const rawExpr = typeof config.expression === 'string' ? config.expression.trim() : '';
            let isTruthy = false;
            let actualValue: unknown = undefined;

            if (rawExpr.length > 0) {
              const evalRes = await evaluateSandboxedCondition(
                rawExpr,
                resolvedInputs,
                context,
                { timeoutMs: 3000 },
              );
              isTruthy = evalRes.isTruthy;
              actualValue = evalRes.actualValue;
            } else {
              isTruthy = false;
              actualValue = 'empty_expression';
            }

            if (isTruthy) {
              matchedBranch = config.expressionTargetHandle || 'if_true';
            } else {
              matchedBranch = defaultBranch || 'else';
            }

            const exprRule: ConditionRule = {
              id: 'expression_rule',
              variable: rawExpr,
              operator: 'regex_match',
              value: 'truthy',
              targetHandle: config.expressionTargetHandle || 'if_true',
            };

            if (isTruthy) {
              matchedRule = exprRule;
            }

            evaluatedConditions.push({
              rule: exprRule,
              matched: isTruthy,
              actualValue,
            });
          } else {
            // Traditional visual rules (conditions array)
            for (const rule of conditions) {
              let val: unknown = undefined;
              if (rule.variable) {
                const trimmedVar = rule.variable.trim();
                if (trimmedVar.startsWith('{{') && trimmedVar.endsWith('}}')) {
                  const resolved = resolveObjectVariables({ v: trimmedVar }, context);
                  val = resolved['v'];
                } else {
                  val = resolvedInputs[trimmedVar] ?? context[trimmedVar];
                }
              } else {
                const firstKey = Object.keys(resolvedInputs)[0];
                if (firstKey) val = resolvedInputs[firstKey];
              }

              const isMatch = evaluateCondition(rule, val);
              evaluatedConditions.push({ rule, matched: isMatch, actualValue: val });
              if (isMatch && !matchedRule) {
                matchedRule = rule;
                matchedBranch = rule.targetHandle || 'if_true';
                break;
              }
            }
          }

          output = {
            activeBranch: matchedBranch,
            matchedRule: matchedRule ?? null,
            evaluatedConditions,
            output: { activeBranch: matchedBranch },
          };
          break;
        }

        case 'aggregator': {
          const config = (node.data.config || {}) as unknown as AggregatorNodeConfig;
          const mode = config.mode || 'first_available';
          const outputKey = config.outputKey || 'result';

          let aggregatedValue: unknown = null;

          if (mode === 'first_available') {
            for (const edge of incomingEdges) {
              if (!skippedNodes.has(edge.source) && context[edge.source]) {
                const srcOut = context[edge.source]!;
                aggregatedValue =
                  srcOut['promptText'] ??
                  srcOut['output'] ??
                  srcOut['result'] ??
                  srcOut['response'] ??
                  srcOut['finalResult'] ??
                  srcOut;
                break;
              }
            }
          } else if (mode === 'merge_all') {
            const merged: Record<string, unknown> = {};
            for (const edge of incomingEdges) {
              if (!skippedNodes.has(edge.source) && context[edge.source]) {
                const srcOut = context[edge.source]!;
                merged[edge.source] =
                  srcOut['promptText'] ??
                  srcOut['output'] ??
                  srcOut['result'] ??
                  srcOut['response'] ??
                  srcOut;
              }
            }
            aggregatedValue = merged;
          } else if (mode === 'wait_all') {
            const merged: Record<string, unknown> = {};
            for (const edge of incomingEdges) {
              if (skippedNodes.has(edge.source)) {
                merged[edge.source] = null;
              } else {
                const srcOut = context[edge.source] || {};
                merged[edge.source] =
                  srcOut['output'] ?? srcOut['result'] ?? srcOut['response'] ?? srcOut;
              }
            }
            aggregatedValue = merged;
          }

          output = {
            [outputKey]: aggregatedValue,
            result: aggregatedValue,
            output: aggregatedValue,
            mode,
          };
          break;
        }

        case 'http': {
          const config = (node.data.config || {}) as unknown as HttpNodeConfig;
          let rawUrl = String(resolvedInputs['url'] || config.url || '').trim();

          if (!rawUrl) {
            throw new Error(`HTTP Node "${node.data.label || node.id}" requires a valid URL.`);
          }

          if (
            rawUrl.startsWith('file:') ||
            rawUrl.startsWith('javascript:') ||
            rawUrl.startsWith('data:')
          ) {
            throw new Error(`Security Exception: Forbidden or unsafe URL protocol "${rawUrl}"`);
          }

          if (!rawUrl.includes('://')) {
            rawUrl = `https://${rawUrl}`;
          }

          const urlObj = new URL(rawUrl);

          if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
            throw new Error(
              `Security Exception: Only http/https protocols are allowed, got "${urlObj.protocol}"`,
            );
          }
          // Block cloud metadata / link-local / unspecified targets. localhost and RFC1918
          // stay allowed on purpose: local-first users legitimately call Ollama or LAN services.
          const hostname = urlObj.hostname.toLowerCase().replace(/^\[|\]$/g, '');
          if (
            /^169\.254\./.test(hostname) ||
            /^0\.0\.0\.0$/.test(hostname) ||
            /^fe80:/.test(hostname) ||
            /^::$/.test(hostname) ||
            hostname === 'metadata.google.internal'
          ) {
            throw new Error(
              `Security Exception: Requests to link-local or cloud metadata address "${hostname}" are blocked`,
            );
          }

          // Normalize and resolve query parameters (supports both Array<{key, value}> and Record<string, unknown>)
          const rawQueryParams: Record<string, unknown> = {};
          if (Array.isArray(config.queryParams)) {
            for (const item of config.queryParams) {
              if (item && typeof item === 'object' && 'key' in item) {
                const rec = item as Record<string, unknown>;
                rawQueryParams[String(rec.key)] = rec.value ?? '';
              }
            }
          } else if (config.queryParams && typeof config.queryParams === 'object') {
            for (const [k, v] of Object.entries(config.queryParams as Record<string, unknown>)) {
              if (v && typeof v === 'object' && 'key' in v) {
                const rec = v as Record<string, unknown>;
                rawQueryParams[String(rec.key || k)] = rec.value ?? '';
              } else {
                rawQueryParams[k] = v;
              }
            }
          }

          const resolvedQueryParams = resolveObjectVariables(rawQueryParams, context) as Record<string, unknown>;
          for (const [k, v] of Object.entries(resolvedQueryParams)) {
            if (v !== undefined && v !== null && v !== '') {
              urlObj.searchParams.set(k, String(v));
            }
          }
          const targetUrl = urlObj.toString();

          // Normalize and resolve headers
          const rawHeaders: Record<string, unknown> = {};
          if (Array.isArray(config.headers)) {
            for (const item of config.headers) {
              if (item && typeof item === 'object' && 'key' in item) {
                const rec = item as Record<string, unknown>;
                rawHeaders[String(rec.key)] = rec.value ?? '';
              }
            }
          } else if (config.headers && typeof config.headers === 'object') {
            for (const [k, v] of Object.entries(config.headers as Record<string, unknown>)) {
              if (v && typeof v === 'object' && 'key' in v) {
                const rec = v as Record<string, unknown>;
                rawHeaders[String(rec.key || k)] = rec.value ?? '';
              } else {
                rawHeaders[k] = v;
              }
            }
          }

          const resolvedHeaders = resolveObjectVariables(rawHeaders, context) as Record<string, unknown>;
          const reqHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
          };
          for (const [hk, hv] of Object.entries(resolvedHeaders)) {
            if (hv !== undefined && hv !== null && hv !== '') {
              reqHeaders[hk] = String(hv);
            }
          }

          const authType = config.authType || 'none';
          const authConfig = config.authConfig || {};
          if (authType === 'bearer' && authConfig.token) {
            reqHeaders['Authorization'] = `Bearer ${authConfig.token}`;
          } else if (authType === 'basic' && (authConfig.username || authConfig.password)) {
            const creds = btoa(`${authConfig.username || ''}:${authConfig.password || ''}`);
            reqHeaders['Authorization'] = `Basic ${creds}`;
          } else if (authType === 'api-key' && authConfig.keyName && authConfig.keyValue) {
            if (authConfig.addTo === 'query') {
              urlObj.searchParams.set(authConfig.keyName, authConfig.keyValue);
            } else {
              reqHeaders[authConfig.keyName] = authConfig.keyValue;
            }
          }

          const method = (config.method || 'GET').toUpperCase() as HttpMethod;
          let body: BodyInit | undefined = undefined;
          if (['POST', 'PUT', 'PATCH'].includes(method)) {
            const bodyContent =
              config.bodyContent ?? resolvedInputs['body'] ?? resolvedInputs['bodyContent'];
            if (typeof bodyContent === 'object') {
              body = JSON.stringify(bodyContent);
            } else if (typeof bodyContent === 'string' && bodyContent.trim()) {
              body = bodyContent;
            }
          }

          const timeoutMs = config.timeout || 30000;
          const retryConfig = config.retryConfig || {
            maxRetries: 0,
            retryDelayMs: 1000,
            retryOn: [500, 502, 503, 504],
          };
          const retryOn = retryConfig.retryOn || [500, 502, 503, 504];

          let attempt = 0;
          let lastError: unknown = null;
          let responseData: unknown = null;
          let respStatus = 200;
          let respStatusText = 'OK';
          const respHeaders: Record<string, string> = {};
          const httpStartTime = Date.now();

          // Mock bypass for offline test mode or skipLLM
          if (
            options?.skipLLM &&
            (targetUrl.includes('example.com') ||
              targetUrl.includes('weather') ||
              targetUrl.includes('api.mock'))
          ) {
            responseData = { mock: true, weather: 'Sunny', temperature: '22C', url: targetUrl };
            respStatus = 200;
            respStatusText = 'OK (Mock)';
          } else {
            while (attempt <= retryConfig.maxRetries) {
              if (signal.aborted) {
                throw new Error('Workflow execution aborted by user.');
              }

              const timeoutCtrl = new AbortController();
              const timeoutId = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
              try {
                const mergedSignal =
                  typeof AbortSignal.any === 'function'
                    ? AbortSignal.any([signal, timeoutCtrl.signal])
                    : timeoutCtrl.signal;

                const res = await fetch(urlObj.toString(), {
                  method,
                  headers: reqHeaders,
                  body: ['GET', 'HEAD'].includes(method) ? undefined : body,
                  signal: mergedSignal,
                });
                clearTimeout(timeoutId);

                respStatus = res.status;
                respStatusText = res.statusText;
                res.headers.forEach((v, k) => {
                  respHeaders[k] = v;
                });

                if (!res.ok && retryOn.includes(res.status) && attempt < retryConfig.maxRetries) {
                  attempt++;
                  const delay = retryConfig.retryDelayMs * Math.pow(2, attempt - 1);
                  await new Promise((r) => setTimeout(r, delay));
                  continue;
                }

                const contentType = res.headers.get('content-type') || '';
                if (contentType.includes('application/json') || config.responseType === 'json') {
                  responseData = await res.json().catch(() => res.text());
                } else {
                  responseData = await res.text();
                }
                lastError = null;
                break;
              } catch (err: unknown) {
                lastError = err;
                if (attempt < retryConfig.maxRetries) {
                  attempt++;
                  const delay = retryConfig.retryDelayMs * Math.pow(2, attempt - 1);
                  await new Promise((r) => setTimeout(r, delay));
                } else {
                  break;
                }
              } finally {
                clearTimeout(timeoutId);
              }
            }

            if (lastError) {
              throw new Error(
                `HTTP Request Failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
              );
            }
          }

          const latencyMs = Date.now() - httpStartTime;
          output = {
            status: respStatus,
            statusText: respStatusText,
            headers: respHeaders,
            data: responseData,
            latencyMs,
            response:
              typeof responseData === 'string' ? responseData : JSON.stringify(responseData),
            output: responseData,
          };
          break;
        }

        case 'agent': {
          const config = (node.data.config || {}) as unknown as AgentNodeConfig;
          const userPrompt = typeof resolvedInputs['prompt'] === 'string' 
            ? resolvedInputs['prompt'] 
            : typeof resolvedInputs['query'] === 'string'
            ? resolvedInputs['query']
            : JSON.stringify(resolvedInputs);
          
          const systemPrompt = config.systemPrompt;
          const maxIterations = config.maxIterations || RUNTIME_DEFAULTS.AGENT_DEFAULT_MAX_ITERATIONS;
          const temperature = config.temperature ?? 0.7;
          const configuredModel = config.model;
          const maxTokenBudget = Math.max(0, config.maxTokenBudget ?? RUNTIME_DEFAULTS.AGENT_TOKEN_BUDGET);

          const settings = this.resolveSettings(options);

          const loopDetectionEnabled =
            config.loopDetectionEnabled ??
            settings.runtimeProtection?.loopDetectionEnabled ??
            RUNTIME_DEFAULTS.AGENT_LOOP_DETECTION_ENABLED;
          const loopDetectionThreshold =
            config.loopDetectionThreshold ??
            settings.runtimeProtection?.loopDetectionThreshold ??
            RUNTIME_DEFAULTS.AGENT_LOOP_DETECTION_THRESHOLD;

          const toolTimeoutEnabled =
            settings.runtimeProtection?.toolTimeoutEnabled ??
            RUNTIME_DEFAULTS.TOOL_EXECUTION_TIMEOUT_ENABLED;
          const toolTimeoutSeconds =
            settings.runtimeProtection?.toolTimeoutSeconds ??
            RUNTIME_DEFAULTS.TOOL_EXECUTION_TIMEOUT_SECONDS;
          const toolTimeoutMs = toolTimeoutEnabled ? toolTimeoutSeconds * 1000 : undefined;
          const sandboxTimeoutMs =
            (settings.runtimeProtection?.sandboxTimeoutSeconds ??
              RUNTIME_DEFAULTS.SANDBOX_TIMEOUT_SECONDS) * 1000;

          let consecutiveIdenticalCount = 0;
          let lastCallSig = '';
          let isDeadlockTripped = false;

          // Tools setup
          const tools = (config.tools || []).map((t) => ({
            type: 'function' as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.schema || {},
            },
          }));

          let messages: ChatMessage[] = [];
          if (systemPrompt) {
            messages.push({ role: 'system', content: systemPrompt });
          }
          messages.push({ role: 'user', content: userPrompt });
          
          const targetModel = resolveTargetModel(
            configuredModel,
            settings.provider,
            settings.availableModels,
            settings.model,
          );

          // ── Module 2 (Context Engineering): Context Limits & Tracker ──────
          const effectiveContextLimit = (config.maxContextTokens as number) > 0
            ? (config.maxContextTokens as number)
            : resolveModelContextLimit(targetModel);
          const effectiveMaxToolResultChars = typeof config.maxToolResultChars === 'number'
            ? config.maxToolResultChars
            : RUNTIME_DEFAULTS.TOOL_RESULT_MAX_CHARS;
          const effectiveMaxHistoryTurns = typeof config.maxHistoryTurns === 'number'
            ? config.maxHistoryTurns
            : RUNTIME_DEFAULTS.AGENT_MAX_HISTORY_TURNS;
          const contextTracker = new ContextTracker(effectiveContextLimit);

          const isValidationOnly = Boolean(options?.skipLLM || options?.validationOnly);

          let finalResponse = '';
          const totalUsage = { prompt: 0, completion: 0, total: 0 };
          let iterationCount = 0;

          if (settings.hasKey && !isValidationOnly) {
            for (let iter = 1; iter <= maxIterations; iter++) {
              iterationCount = iter;
              if (signal.aborted) {
                throw new Error('Workflow execution aborted by user.');
              }

              // ── Layer 2: Dual Anchor + Atomic Turn Sliding Window Pruning ──
              if (effectiveMaxHistoryTurns > 0) {
                const pruneRes = applySlidingWindowPruning(messages, {
                  maxTurns: effectiveMaxHistoryTurns,
                  maxTokens: Math.floor(effectiveContextLimit * RUNTIME_DEFAULTS.CONTEXT_WARNING_THRESHOLD_RATIO),
                });
                if (pruneRes.isPruned) {
                  messages = pruneRes.messages;
                  contextTracker.recordPrune(pruneRes.prunedTurnCount, pruneRes.omittedTokensEstimated);
                  const pruneNotice = `\n[Context Pruned] Retained initial goal & latest ${pruneRes.retainedTurnCount} turns. Pruned ${pruneRes.prunedTurnCount} earlier turns (saved ~${pruneRes.omittedTokensEstimated.toLocaleString()} tokens).\n`;
                  if (onChunk) {
                    onChunk({
                      delta: pruneNotice,
                      fullContent: finalResponse + pruneNotice,
                    });
                  }
                }
              }

              // Layer 0: Context Observability Snapshot
              const preMetric = contextTracker.recordPreCall(iter, messages);
              if (preMetric.warning && onChunk) {
                onChunk({
                  delta: `\n[Agent Context Warning] ${preMetric.warningReason}\n`,
                  fullContent: finalResponse + `\n[Agent Context Warning] ${preMetric.warningReason}\n`,
                });
              }

              if (onChunk) {
                onChunk({
                  delta: `\n[Agent Iteration ${iter}] Thinking...\n`,
                  fullContent: finalResponse + `\n[Agent Iteration ${iter}] Thinking...\n`
                });
              }

              const llmResult = await streamChatCompletion(
                {
                  baseUrl: settings.baseUrl,
                  apiKey: settings.apiKey,
                  model: targetModel,
                  messages,
                  temperature,
                  tools: tools.length > 0 ? tools : undefined,
                  signal,
                },
                {
                  onChunk: (chunk) => {
                    if (onChunk && chunk.delta) {
                       onChunk({
                         delta: chunk.delta,
                         fullContent: finalResponse + chunk.fullContent
                       });
                    }
                  },
                }
              );

              if (llmResult.usage) {
                totalUsage.prompt += llmResult.usage.prompt;
                totalUsage.completion += llmResult.usage.completion;
                totalUsage.total += llmResult.usage.total;
                contextTracker.recordPostCall(llmResult.usage.prompt);
              }

              // ── Safeguard: Token Budget Limiter ─────────────────────────
              if (maxTokenBudget > 0 && totalUsage.total >= maxTokenBudget) {
                const budgetMsg = `\n[Agent Token Budget Exceeded] Total ${totalUsage.total} tokens reached budget limit of ${maxTokenBudget}. Terminating loop.\n`;
                if (onChunk) {
                  onChunk({
                    delta: budgetMsg,
                    fullContent: finalResponse + budgetMsg,
                  });
                }
                finalResponse += budgetMsg;
                break;
              }

              const assistantMessage: ChatMessage = { 
                role: 'assistant', 
                content: llmResult.response 
              };

              if (llmResult.toolCalls && llmResult.toolCalls.length > 0) {
                assistantMessage.tool_calls = llmResult.toolCalls;
                messages.push(assistantMessage);
                
                finalResponse += llmResult.response || '';

                for (const tc of llmResult.toolCalls) {
                  const toolName = tc.function.name;
                  const toolArgsStr = tc.function.arguments;

                  // ── Safeguard: Looping Tool-Call Deadlock Detection ───────
                  const callSig = `${toolName}:${toolArgsStr}`;
                  if (callSig === lastCallSig) {
                    consecutiveIdenticalCount++;
                  } else {
                    lastCallSig = callSig;
                    consecutiveIdenticalCount = 1;
                  }

                  if (loopDetectionEnabled) {
                    if (consecutiveIdenticalCount >= loopDetectionThreshold) {
                      isDeadlockTripped = true;
                      const deadlockMsg = `\n[Agent Deadlock Protection] Tripped: ${consecutiveIdenticalCount} consecutive identical calls to "${toolName}". Terminating loop to prevent token waste.\n`;
                      if (onChunk) {
                        onChunk({
                          delta: deadlockMsg,
                          fullContent: finalResponse + deadlockMsg,
                        });
                      }
                      finalResponse += deadlockMsg;
                      messages.push({
                        role: 'tool',
                        tool_call_id: tc.id,
                        content: `Observation: Execution halted by Deadlock Breaker (${consecutiveIdenticalCount} identical calls). Please synthesize conclusion immediately.`,
                      });
                      break;
                    } else if (consecutiveIdenticalCount === RUNTIME_DEFAULTS.AGENT_LOOP_DETECTION_HINT_THRESHOLD) {
                      messages.push({
                        role: 'user',
                        content: `[System Hint: You invoked tool "${toolName}" twice with identical parameters. If polling or awaiting state change, continue; otherwise synthesize your final answer.]`,
                      });
                    }
                  }

                  if (onChunk) {
                    onChunk({
                      delta: `\n[Agent Tool Call] ${toolName}(${toolArgsStr})\n`,
                      fullContent: finalResponse + `\n[Agent Tool Call] ${toolName}(${toolArgsStr})\n`
                    });
                  }

                  let toolArgs: Record<string, unknown> = {};
                  try {
                    toolArgs = JSON.parse(toolArgsStr);
                  } catch {
                    // Ignore JSON parse error on malformed tool arguments
                  }

                  const binding = config.tools?.find(t => t.name === toolName);
                  let toolResultStr = '';

                  if (!binding) {
                    toolResultStr = `Observation: Error - Tool "${toolName}" not found.`;
                  } else {
                    try {
                      switch (binding.type) {
                        case 'builtin_code': {
                          const sandboxRes = await runSandboxedScript(binding.implementation || '', toolArgs, { timeoutMs: sandboxTimeoutMs });
                          toolResultStr = typeof sandboxRes.result === 'string' ? sandboxRes.result : JSON.stringify(sandboxRes.result);
                          break;
                        }
                        case 'builtin_http': {
                          const url = binding.implementation || '';
                          let fetchSignal = signal;
                          let fetchTimer: ReturnType<typeof setTimeout> | undefined;
                          if (toolTimeoutMs) {
                            const timeoutController = new AbortController();
                            fetchTimer = setTimeout(
                              () => timeoutController.abort(new Error(`Tool HTTP request timed out (>${toolTimeoutSeconds}s)`)),
                              toolTimeoutMs,
                            );
                            if (signal) {
                              signal.addEventListener('abort', () => timeoutController.abort(), { once: true });
                            }
                            fetchSignal = timeoutController.signal;
                          }
                          try {
                            const res = await fetch(url, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify(toolArgs),
                              signal: fetchSignal,
                            });
                            toolResultStr = await res.text();
                          } finally {
                            if (fetchTimer) clearTimeout(fetchTimer);
                          }
                          break;
                        }
                        case 'canvas_node': {
                          if (nodeMap && binding.implementation) {
                            const targetNode = nodeMap.get(binding.implementation);
                            if (targetNode) {
                              const nodeCtx: Record<string, Record<string, unknown>> = {
                                'global_input': toolArgs
                              };
                              const res = await this.executeNodeInternal(
                                targetNode,
                                nodeCtx,
                                signal,
                                undefined,
                                { inputs: toolArgs },
                                [],
                                new Set(),
                                nodeMap
                              );
                              toolResultStr = res.status === 'success' ? JSON.stringify(res.output) : `Observation: Error in delegated node - ${res.error}`;
                            } else {
                              toolResultStr = `Observation: Error - Target node "${binding.implementation}" not found in graph`;
                            }
                          } else {
                            toolResultStr = "Observation: Error - canvas_node binding missing nodeMap or implementation";
                          }
                          break;
                        }
                        case 'custom_schema': {
                          toolResultStr = "Observation: Custom tool execution not yet supported";
                          break;
                        }
                        default:
                          toolResultStr = `Observation: Error - Unknown tool type "${binding.type}"`;
                      }
                    } catch (e: unknown) {
                      toolResultStr = `Observation: Error executing tool "${toolName}": ${e instanceof Error ? e.message : String(e)}`;
                    }
                  }

                  // ── Module 2: Layer 1 Tool Result Clamping & Safe Offloading ──
                  const clamped = clampToolResult(toolResultStr, {
                    maxChars: effectiveMaxToolResultChars,
                    toolName,
                  });

                  if (clamped.isClamped) {
                    const clampMetric: ClampedToolMetric = {
                      toolName,
                      originalChars: clamped.originalChars,
                      clampedChars: clamped.clampedChars,
                      originalTokensEstimated: clamped.originalTokensEstimated,
                      clampedTokensEstimated: clamped.clampedTokensEstimated,
                    };
                    const allMetrics = contextTracker.getAllMetrics();
                    const lastMetric = allMetrics[allMetrics.length - 1];
                    if (lastMetric) {
                      lastMetric.clampedTools.push(clampMetric);
                    }
                    if (onChunk) {
                      const clampMsg = `\n[Context Guard] Tool "${toolName}" output clamped from ${clamped.originalChars.toLocaleString()} to ${clamped.clampedChars.toLocaleString()} chars (saved approx. ${clamped.omittedTokensEstimated.toLocaleString()} tokens).\n`;
                      onChunk({
                        delta: clampMsg,
                        fullContent: finalResponse + clampMsg,
                      });
                    }
                  }

                  messages.push({
                    role: 'tool',
                    tool_call_id: tc.id,
                    content: clamped.content,
                  });
                }

                if (isDeadlockTripped) {
                  break;
                }

                // If max iterations reached on tool call, perform terminal synthesis
                if (iter === maxIterations) {
                  if (onChunk) {
                    onChunk({
                      delta: `\n[Agent Max Iterations Reached] Synthesizing final answer...\n`,
                      fullContent: finalResponse + `\n[Agent Max Iterations Reached] Synthesizing final answer...\n`,
                    });
                  }
                  messages.push({
                    role: 'user',
                    content:
                      'You have reached the maximum tool-calling iteration limit. Please synthesize your final conclusion based on all prior findings and tool results.',
                  });
                  contextTracker.recordPreCall(iter + 1, messages);
                  try {
                    const terminalLlmResult = await streamChatCompletion(
                      {
                        baseUrl: settings.baseUrl,
                        apiKey: settings.apiKey,
                        model: targetModel,
                        messages,
                        temperature,
                        tool_choice: 'none',
                        signal,
                      },
                      {
                        onChunk: (chunk) => {
                          if (onChunk && chunk.delta) {
                            onChunk({
                              delta: chunk.delta,
                              fullContent: finalResponse + chunk.fullContent,
                            });
                          }
                        },
                      },
                    );
                    finalResponse += terminalLlmResult.response;
                    messages.push({
                      role: 'assistant',
                      content: terminalLlmResult.response,
                    });
                    if (terminalLlmResult.usage) {
                      totalUsage.prompt += terminalLlmResult.usage.prompt;
                      totalUsage.completion += terminalLlmResult.usage.completion;
                      totalUsage.total += terminalLlmResult.usage.total;
                      contextTracker.recordPostCall(terminalLlmResult.usage.prompt);
                    }
                  } catch {
                    // Fallback to existing response
                  }
                  break;
                }
              } else {
                finalResponse += llmResult.response;
                messages.push(assistantMessage);
                if (onChunk) {
                  onChunk({
                    delta: llmResult.response,
                    fullContent: finalResponse
                  });
                }
                break;
              }
            }
            output = {
              response: finalResponse,
              usage: totalUsage,
              iterations: iterationCount,
              model: targetModel,
              messages: messages as unknown as Record<string, unknown>[],
              contextMetrics: contextTracker.getAllMetrics(),
              maxContextTokens: effectiveContextLimit,
              peakContextTokens: contextTracker.getPeakEstimatedTokens(),
              clampedToolCallsCount: contextTracker.getClampedToolCount(),
              totalTokensSavedByPruning: contextTracker.getTotalTokensSavedByPruning(),
              output: finalResponse
            };
          } else {
            const mockText = `[Flow Validation] Simulated agent execution for "${node.data.label}"`;
            if (onChunk) {
              onChunk({ delta: mockText, fullContent: mockText });
            }
            output = {
              response: mockText,
              usage: { prompt: 50, completion: 50, total: 100 },
              iterations: 1,
              model: configuredModel || settings.model || 'mock-agent',
              contextMetrics: [
                {
                  iteration: 1,
                  messageCount: messages.length,
                  estimatedPromptTokens: 50,
                  actualPromptTokens: 50,
                  breakdown: estimateContextBreakdown(messages),
                  contextLimit: effectiveContextLimit,
                  utilizationRatio: 50 / effectiveContextLimit,
                  warning: false,
                  clampedTools: [],
                },
              ],
              maxContextTokens: effectiveContextLimit,
              peakContextTokens: 50,
              clampedToolCallsCount: 0,
              totalTokensSavedByPruning: 0,
              output: mockText
            };
          }
          break;
        }

        case 'loop': {
          const loopConfig = (node.data.config || {}) as {
            inputArrayVariable?: string;
            targetWorkflowId?: string;
            targetNodeId?: string;
            maxConcurrency?: number;
            itemTimeoutMs?: number;
          };
          const arrayVarName = loopConfig.inputArrayVariable || 'items';
          const globalInputs = (context['global_input'] as Record<string, unknown>) || options?.inputs || {};
          let inputArray: unknown[] = [];

          const rawArray =
            resolvedInputs[arrayVarName] ??
            resolvedInputs['items'] ??
            resolvedInputs['input'] ??
            resolvedInputs['list'] ??
            globalInputs[arrayVarName] ??
            globalInputs['items'] ??
            globalInputs['input'] ??
            globalInputs['list'];
          if (Array.isArray(rawArray)) {
            inputArray = rawArray;
          } else if (typeof rawArray === 'string') {
            try {
              inputArray = JSON.parse(rawArray);
            } catch {
              inputArray = [rawArray];
            }
          } else if (rawArray !== undefined && rawArray !== null) {
            inputArray = [rawArray];
          }

          const targetId = (loopConfig.targetWorkflowId || loopConfig.targetNodeId || '').trim();

          // Case A: No target specified — return resolved array and item count
          if (!targetId) {
            output = {
              results: inputArray.map((item, idx) => ({ index: idx, item })),
              items: inputArray,
              totalItems: inputArray.length,
              summary: `Batch processed ${inputArray.length} items (no target processor bound)`,
            };
            break;
          }

          // Case B: Target processor specified — iterate and delegate execution
          const maxConcurrency = Math.max(1, Math.min(loopConfig.maxConcurrency || 3, 10));
          const results: Array<{
            index: number;
            item: unknown;
            output?: unknown;
            error?: string;
            status: 'success' | 'error';
          }> = [];

          if (nodeMap && nodeMap.has(targetId)) {
            if (targetId === node.id) {
              throw new Error(`Loop node "${node.id}" cannot delegate to itself (recursion detected).`);
            }
            const targetNode = nodeMap.get(targetId)!;
            logger.summary(
              'WorkflowEngine',
              `Loop [${node.id}] processing ${inputArray.length} items using canvas node [${targetId}] (concurrency: ${maxConcurrency})`,
              { targetId, totalItems: inputArray.length, maxConcurrency },
              node.id,
            );

            // Execute in batches up to maxConcurrency
            for (let i = 0; i < inputArray.length; i += maxConcurrency) {
              if (signal.aborted) {
                throw new Error('Loop execution aborted by user.');
              }
              const batch = inputArray.slice(i, i + maxConcurrency);
              const batchPromises = batch.map(async (item, batchIdx) => {
                const idx = i + batchIdx;
                const itemInputs = {
                  item,
                  index: idx,
                  ...globalInputs,
                  ...resolvedInputs,
                };
                const itemCtx: Record<string, Record<string, unknown>> = {
                  ...context,
                  global_input: itemInputs,
                };
                try {
                  const res = await this.executeNodeInternal(
                    targetNode,
                    itemCtx,
                    signal,
                    undefined,
                    { ...options, inputs: itemInputs },
                    [],
                    skippedNodes,
                    nodeMap,
                  );
                  if (res.status === 'success') {
                    const unwrapped =
                      res.output &&
                      typeof res.output === 'object' &&
                      'result' in res.output &&
                      typeof res.output.result === 'object' &&
                      res.output.result !== null
                        ? (res.output.result as Record<string, unknown>)
                        : res.output;
                    return { index: idx, item, output: unwrapped, status: 'success' as const };
                  } else {
                    return { index: idx, item, error: res.error, status: 'error' as const };
                  }
                } catch (e: unknown) {
                  return {
                    index: idx,
                    item,
                    error: e instanceof Error ? e.message : String(e),
                    status: 'error' as const,
                  };
                }
              });

              const batchResults = await Promise.all(batchPromises);
              results.push(...batchResults);
            }

            output = {
              results,
              totalItems: inputArray.length,
              successCount: results.filter((r) => r.status === 'success').length,
              errorCount: results.filter((r) => r.status === 'error').length,
              outputs: results.map((r) => r.output),
            };
            break;
          }

          // If target is not in nodeMap, verify if it is a sub-workflow
          let targetGraph: GraphInput | null = null;
          const contextWorkflows = options?.context?.subWorkflows as Record<string, GraphInput> | undefined;
          if (contextWorkflows && contextWorkflows[targetId]) {
            targetGraph = contextWorkflows[targetId];
          }

          if (!targetGraph) {
            try {
              const fullWf = await indexedDb.getCompleteWorkflow(targetId);
              if (fullWf && Array.isArray(fullWf.nodes)) {
                targetGraph = { nodes: fullWf.nodes, edges: fullWf.edges || [] };
              }
            } catch (err: unknown) {
              logger.detailed('WorkflowEngine', `Failed to load loop target workflow "${targetId}": ${String(err)}`);
            }
          }

          if (targetGraph) {
            logger.summary(
              'WorkflowEngine',
              `Loop [${node.id}] processing ${inputArray.length} items using nested workflow "${targetId}"`,
              { targetId, totalItems: inputArray.length },
              node.id,
            );

            for (let i = 0; i < inputArray.length; i += maxConcurrency) {
              if (signal.aborted) {
                throw new Error('Loop execution aborted by user.');
              }
              const batch = inputArray.slice(i, i + maxConcurrency);
              const batchPromises = batch.map(async (item, batchIdx) => {
                const idx = i + batchIdx;
                const itemInputs = {
                  item,
                  index: idx,
                  ...globalInputs,
                  ...resolvedInputs,
                };
                const subEngine = new BrowserWorkflowEngine();
                let subOut: Record<string, unknown> = {};
                let subErr: string | null = null;

                try {
                  for await (const evt of subEngine.executeWorkflow(targetGraph!, {
                    inputs: itemInputs,
                    signal,
                    triggerMode: 'subworkflow',
                    workflowId: targetId,
                    context: options?.context,
                  })) {
                    if (evt.type === 'WORKFLOW_COMPLETE') {
                      subOut = evt.payload.outputs || {};
                    } else if (evt.type === 'WORKFLOW_ERROR') {
                      subErr = evt.payload.error;
                    }
                  }
                  if (subErr) {
                    return { index: idx, item, error: subErr, status: 'error' as const };
                  }
                  return { index: idx, item, output: subOut, status: 'success' as const };
                } catch (e: unknown) {
                  return {
                    index: idx,
                    item,
                    error: e instanceof Error ? e.message : String(e),
                    status: 'error' as const,
                  };
                }
              });

              const batchResults = await Promise.all(batchPromises);
              results.push(...batchResults);
            }

            output = {
              results,
              totalItems: inputArray.length,
              successCount: results.filter((r) => r.status === 'success').length,
              errorCount: results.filter((r) => r.status === 'error').length,
              outputs: results.map((r) => r.output),
            };
            break;
          }

          throw new Error(
            `Loop node "${node.id}" execution failed: Target "${targetId}" not found in canvas or persistent storage.`,
          );
        }

        case 'sub_workflow': {
          const subConfig = (node.data.config || {}) as {
            targetWorkflowId?: string;
            workflowId?: string;
            inputMapping?: Record<string, string>;
            outputMapping?: Record<string, string>;
            allowStub?: boolean;
          };
          const targetId = (subConfig.targetWorkflowId || subConfig.workflowId || '').trim();

          const isStrict =
            options?.context?.strictSubWorkflow !== false &&
            !subConfig.allowStub;

          const globalInputs = (context['global_input'] as Record<string, unknown>) || options?.inputs || {};
          let isolatedInputs: Record<string, unknown>;
          try {
            isolatedInputs = structuredClone({ ...globalInputs, ...resolvedInputs });
          } catch {
            isolatedInputs = JSON.parse(JSON.stringify({ ...globalInputs, ...resolvedInputs }));
          }

          if (!targetId) {
            if (isStrict) {
              throw new Error(
                `SubWorkflow node "${node.id}" execution failed: Target workflow or canvas node ID is not specified.`,
              );
            }
            output = {
              result: `[Sub-Workflow] Executed workflow "unspecified" (isolated scope)`,
              output: isolatedInputs,
              targetWorkflowId: '',
              isExperimentalStub: true,
            };
            break;
          }

          // Direct recursion safeguard
          if (targetId === node.id) {
            throw new Error(`SubWorkflow node "${node.id}" cannot delegate to itself (recursion detected).`);
          }

          // Indirect recursion & delegation depth safeguards
          const callChain = ((options?.context?.callChain as string[]) || []).slice();
          if (callChain.includes(targetId)) {
            const fullChain = [...callChain, node.id, targetId].join(' -> ');
            throw new Error(
              `SubWorkflow cycle detected: ${fullChain} (indirect recursion is strictly prohibited)`,
            );
          }

          const maxDepth = RUNTIME_DEFAULTS.MAX_DELEGATION_DEPTH;
          if (callChain.length >= maxDepth) {
            throw new Error(
              `SubWorkflow maximum delegation depth (${maxDepth}) exceeded: ${[...callChain, node.id, targetId].join(' -> ')}`,
            );
          }

          const nextChain = [...callChain, node.id];

          // Apply input mapping if configured
          if (subConfig.inputMapping && typeof subConfig.inputMapping === 'object') {
            for (const [targetKey, sourceKey] of Object.entries(subConfig.inputMapping)) {
              if (sourceKey in isolatedInputs) {
                isolatedInputs[targetKey] = isolatedInputs[sourceKey];
              }
            }
          }

          // Mode 1: Canvas Node Delegation (Canvas node exists in nodeMap)
          if (nodeMap && nodeMap.has(targetId)) {
            const targetNode = nodeMap.get(targetId)!;
            logger.summary(
              'WorkflowEngine',
              `SubWorkflow [${node.id}] delegating execution to canvas node [${targetId}] (${targetNode.data?.type || targetNode.type})`,
              { targetId, nodeType: targetNode.data?.type || targetNode.type },
              node.id,
            );

            const delegatedCtx: Record<string, Record<string, unknown>> = {
              ...context,
              global_input: isolatedInputs,
            };

            const delegatedRes = await this.executeNodeInternal(
              targetNode,
              delegatedCtx,
              signal,
              onChunk,
              {
                ...options,
                inputs: isolatedInputs,
                context: {
                  ...options?.context,
                  callChain: nextChain,
                },
              },
              [],
              skippedNodes,
              nodeMap,
            );

            if (delegatedRes.status === 'error') {
              throw new Error(`SubWorkflow delegated canvas node "${targetId}" failed: ${delegatedRes.error}`);
            }

            const delegatedOutput = delegatedRes.output || {};
            const unwrappedResult =
              delegatedOutput &&
              typeof delegatedOutput === 'object' &&
              'result' in delegatedOutput &&
              typeof delegatedOutput.result === 'object' &&
              delegatedOutput.result !== null
                ? (delegatedOutput.result as Record<string, unknown>)
                : {};

            output = {
              ...delegatedOutput,
              ...unwrappedResult,
              delegatedNodeId: targetId,
              delegatedStatus: 'success',
            };
            break;
          }

          // Mode 2: Nested Subgraph Execution (from options.context.subWorkflows or persistent IndexedDB)
          let targetGraph: GraphInput | null = null;
          const contextWorkflows = options?.context?.subWorkflows as Record<string, GraphInput> | undefined;
          if (contextWorkflows && contextWorkflows[targetId]) {
            targetGraph = contextWorkflows[targetId];
          }

          if (!targetGraph) {
            try {
              const fullWf = await indexedDb.getCompleteWorkflow(targetId);
              if (fullWf && Array.isArray(fullWf.nodes)) {
                targetGraph = {
                  nodes: fullWf.nodes,
                  edges: fullWf.edges || [],
                };
              }
            } catch (err: unknown) {
              logger.detailed('WorkflowEngine', `Failed to load workflow "${targetId}" from IndexedDB: ${String(err)}`);
            }
          }

          if (targetGraph) {
            logger.summary(
              'WorkflowEngine',
              `SubWorkflow [${node.id}] executing nested workflow "${targetId}" (${targetGraph.nodes.length} nodes)`,
              { targetId, nodeCount: targetGraph.nodes.length },
              node.id,
            );

            const subEngine = new BrowserWorkflowEngine();
            let subFinalOutput: Record<string, unknown> = {};
            let subExecutionError: string | null = null;

            for await (const evt of subEngine.executeWorkflow(targetGraph, {
              inputs: isolatedInputs,
              signal,
              triggerMode: 'subworkflow',
              workflowId: targetId,
              context: {
                ...options?.context,
                callChain: nextChain,
              },
            })) {
              if (evt.type === 'WORKFLOW_COMPLETE') {
                subFinalOutput = evt.payload.outputs || {};
              } else if (evt.type === 'WORKFLOW_ERROR') {
                subExecutionError = evt.payload.error;
              }
            }

            if (subExecutionError) {
              throw new Error(`Nested sub-workflow "${targetId}" failed: ${subExecutionError}`);
            }

            // In nested DAG, find the terminal / final node output
            const lastNode = targetGraph.nodes[targetGraph.nodes.length - 1];
            const lastNodeOutput = lastNode
              ? (subFinalOutput[lastNode.id] as Record<string, unknown> | undefined)
              : undefined;
            const unwrappedNestedResult =
              lastNodeOutput &&
              typeof lastNodeOutput === 'object' &&
              'result' in lastNodeOutput &&
              typeof lastNodeOutput.result === 'object' &&
              lastNodeOutput.result !== null
                ? (lastNodeOutput.result as Record<string, unknown>)
                : {};

            // Apply output mapping if configured
            const mappedOutput = { ...subFinalOutput, ...(lastNodeOutput || {}), ...unwrappedNestedResult };
            if (subConfig.outputMapping && typeof subConfig.outputMapping === 'object') {
              for (const [outKey, srcKey] of Object.entries(subConfig.outputMapping)) {
                if (srcKey in subFinalOutput) {
                  mappedOutput[outKey] = subFinalOutput[srcKey];
                }
              }
            }

            output = {
              ...mappedOutput,
              targetWorkflowId: targetId,
              executedNodeCount: targetGraph.nodes.length,
            };
            break;
          }

          // Target not found in either canvas or storage
          if (isStrict) {
            throw new Error(
              `SubWorkflow node "${node.id}" execution failed: Target "${targetId}" was not found in active canvas or persistent storage.`,
            );
          }

          logger.warn(
            `[SubWorkflow Node] Target "${targetId}" not found in local canvas/storage; falling back to isolated stub execution.`,
          );
          output = {
            result: `[Sub-Workflow] Executed workflow "${targetId}" (isolated scope)`,
            output: isolatedInputs,
            targetWorkflowId: targetId,
            isExperimentalStub: true,
          };
          break;
        }
      }
    }

      const usage = output['usage'] as TokenUsage | undefined;
      const model = (output['model'] as string | undefined) ?? (node.data.config?.['model'] as string | undefined);
      const modelTier = output['modelTier'] as string | undefined;
      const routedModel = output['routedModel'] as string | undefined;
      const escalated = output['escalated'] as boolean | undefined;
      const escalationReason = output['escalationReason'] as string | undefined;

      return {
        nodeId: node.id,
        status: 'success',
        output,
        durationMs: Date.now() - start,
        tokens: usage,
        model,
        ttftMs: capturedTtftMs,
        modelTier,
        routedModel,
        escalated,
        escalationReason,
      };
    } catch (err: unknown) {
      return {
        nodeId: node.id,
        status: 'error',
        output: {},
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - start,
      };
    }
  }
}
