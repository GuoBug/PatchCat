/**
 * @file    tests/retrieval-governance.node.test.ts
 * @description
 *   Contract and integration tests for deterministic retrieval governance:
 *     1. Zero-signal heuristic score fix & Strict Relevance Floor (abstain instead of noise fallback)
 *     2. Deterministic Token Budget Waterfall (`maxContextTokens`, `used_tokens`, `unused_tokens`, `omitted_by_budget`)
 *     3. Document `stated_date` propagation, context annotation, and `preferNewest` disambiguation
 *     4. White-box `explain` evidence chain & `retrieval_summary`
 *     5. BrowserWorkflowEngine `KnowledgeNode -> ConditionNode` deterministic abstention routing
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LocalKnowledgeAdapter } from '../src/services/storage/knowledge-adapter.ts';
import { BrowserWorkflowEngine } from '../src/engine/browser-engine.ts';
import { estimateTextTokens } from '../src/engine/context-manager.ts';
import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from '../src/engine/types.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('LocalKnowledgeAdapter — Relevance Floor, Token Budget, Stated Date & Explain', () => {
  const SEED_KB_ID = 'kb_patchcat_arch';

  it('returns empty chunks and abstained=true on unrelated query when strictRelevanceFloor is enabled (no 2-chunk noise fallback)', async () => {
    const adapter = new LocalKnowledgeAdapter();
    const res = await adapter.retrieve(
      SEED_KB_ID,
      'xylophone flamingo photosynthesis recipe',
      3,
      0.3,
      { strictRelevanceFloor: true },
    );

    assert.strictEqual(res.chunks.length, 0, 'Must not stuff fallback noise chunks');
    assert.strictEqual(res.context, '');
    assert.strictEqual(res.abstained, true);
    assert.strictEqual(res.abstain_reason, 'no_query_match');
    assert.ok(res.retrieval_summary, 'Must include retrieval_summary');
    assert.strictEqual(res.retrieval_summary.total_active_chunks, 7);
    assert.strictEqual(res.retrieval_summary.bm25_hits, 0);
    assert.strictEqual(res.retrieval_summary.vector_hits, 0);
    assert.strictEqual(res.retrieval_summary.filtered_below_floor, 7);
    assert.strictEqual(res.retrieval_summary.used_tokens, 0);
  });

  it('abstained=true also triggers automatically when scoreThreshold > 0 and nothing passes', async () => {
    const adapter = new LocalKnowledgeAdapter();
    const res = await adapter.retrieve(SEED_KB_ID, '番茄炒蛋宫保鸡丁食谱', 3, 0.25);

    assert.strictEqual(res.chunks.length, 0);
    assert.strictEqual(res.abstained, true);
    assert.strictEqual(res.abstain_reason, 'below_relevance_floor');
  });

  it('enforces deterministic maxContextTokens waterfall and tracks used_tokens, unused_tokens, and omitted_by_budget', async () => {
    const adapter = new LocalKnowledgeAdapter();

    // First retrieve without budget to inspect natural token sizes
    const unbounded = await adapter.retrieve(SEED_KB_ID, 'RFC-101 规范标准', 5, 0.2);
    assert.ok(unbounded.chunks.length >= 3, 'Should recall at least 3 chunks unbounded');
    assert.ok(unbounded.retrieval_summary);
    const totalUnboundedTokens = unbounded.retrieval_summary.used_tokens;
    assert.ok(totalUnboundedTokens > 300);

    // Pick a tight budget that fits roughly 1 chunk (~400 tokens)
    const firstChunkBlockTokens = estimateTextTokens(unbounded.context.split('\n\n### ')[0]!);
    const tightBudget = firstChunkBlockTokens + 40;

    const budgeted = await adapter.retrieve(SEED_KB_ID, 'RFC-101 规范标准', 5, 0.2, {
      maxContextTokens: tightBudget,
    });

    assert.ok(budgeted.retrieval_summary);
    assert.strictEqual(budgeted.chunks.length, 1, 'Only rank #1 chunk should fit within tightBudget');
    assert.strictEqual(budgeted.retrieval_summary.budget_tokens, tightBudget);
    assert.ok(budgeted.retrieval_summary.used_tokens <= tightBudget);
    assert.strictEqual(
      budgeted.retrieval_summary.unused_tokens,
      tightBudget - budgeted.retrieval_summary.used_tokens,
    );
    assert.strictEqual(
      budgeted.retrieval_summary.omitted_by_budget,
      unbounded.chunks.length - budgeted.chunks.length,
    );
  });

  it('attaches full white-box explain evidence chain across hybrid and rerank stages', async () => {
    const adapter = new LocalKnowledgeAdapter();

    // 1. Coarse hybrid stage
    const hybridRes = await adapter.retrieve(SEED_KB_ID, 'DAG_CYCLE_DETECTED 死锁检测', 3, 0.1, {
      searchMode: 'hybrid',
    });

    assert.ok(hybridRes.chunks.length >= 1);
    const top = hybridRes.chunks[0]!;
    assert.ok(top.explain, 'Chunk must carry explain structure');
    assert.ok(top.explain.found_by.includes('bm25'));
    assert.ok(top.explain.found_by.includes('vector_heuristic'));
    assert.strictEqual(typeof top.explain.bm25_rank, 'number');
    assert.strictEqual(typeof top.explain.vector_rank, 'number');
    assert.strictEqual(top.explain.rrf_rank, 1);
    assert.strictEqual(top.explain.admitted_by, 'coarse_threshold');
    assert.ok(
      top.explain.lexical_coverage === 'strong' || top.explain.lexical_coverage === 'partial',
    );

    // 2. Two-stage Cross-Encoder rerank stage
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.95 },
            { index: 0, relevance_score: 0.80 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof globalThis.fetch;

    const rerankRes = await adapter.retrieve(SEED_KB_ID, 'DAG_CYCLE_DETECTED 死锁检测', 2, 0.0, {
      searchMode: 'hybrid',
      rerank: {
        enabled: true,
        protocol: 'cohere',
        baseUrl: 'https://api.cohere.com',
        model: 'rerank-v3.5',
      },
    });

    assert.strictEqual(rerankRes.chunks.length, 2);
    assert.strictEqual(rerankRes.chunks[0]!.explain?.rerank_rank, 1);
    assert.strictEqual(rerankRes.chunks[0]!.explain?.admitted_by, 'rerank_threshold');
    assert.strictEqual(typeof rerankRes.chunks[0]!.explain?.rrf_rank, 'number');
  });

  it('extracts stated_date on upload, annotates context header, and disambiguates near-ties with preferNewest', async () => {
    const adapter = new LocalKnowledgeAdapter();
    const kb = await adapter.createKnowledgeBase({ name: 'Policy Versioning KB' });

    await adapter.uploadDocument(kb.id, {
      name: 'refund-policy-v1.md',
      extension: 'md',
      content: [
        '---',
        'effective_date: 2023-01-15',
        '---',
        'Standard refund window policy: enterprise customers receive a 7 day refund window for subscription charges.',
      ].join('\n'),
    });

    await adapter.uploadDocument(kb.id, {
      name: 'refund-policy-v2.md',
      extension: 'md',
      content: [
        '---',
        'effective_date: 2026-11-01',
        '---',
        'Standard refund window policy: enterprise customers receive a 30 day refund window for subscription charges.',
      ].join('\n'),
    });

    const res = await adapter.retrieve(
      kb.id,
      'enterprise refund window policy subscription',
      2,
      0.1,
      { preferNewest: true },
    );

    assert.strictEqual(res.chunks.length, 2);
    assert.strictEqual(res.chunks[0]!.stated_date, '2026-11-01');
    assert.strictEqual(res.chunks[0]!.stated_date_source, 'frontmatter');
    assert.strictEqual(res.chunks[1]!.stated_date, '2023-01-15');
    assert.ok(
      res.context.includes('| Stated Date: 2026-11-01'),
      'Context header must surface Stated Date for LLM temporal disambiguation',
    );
  });
});

describe('BrowserWorkflowEngine — KnowledgeNode Abstention Routing via ConditionNode', () => {
  it('routes to safe refusal branch and skips answer branch when KnowledgeNode emits abstained=true', async () => {
    const engine = new BrowserWorkflowEngine();
    const adapter = new LocalKnowledgeAdapter();
    const SECRET = 'sk-must-not-leak-in-abstain-output';

    const nodes: WorkflowNode[] = [
      {
        id: 'knowledge_1',
        type: 'knowledge',
        position: { x: 0, y: 0 },
        data: {
          label: 'Strict KB Lookup',
          type: 'knowledge',
          status: 'idle',
          inputs: {},
          outputs: {},
          config: {
            knowledgeBaseId: 'kb_patchcat_arch',
            query: 'completely unrelated culinary pasta question',
            topK: 3,
            scoreThreshold: 0.3,
            strictRelevanceFloor: true,
            maxContextTokens: 800,
            rerank: {
              enabled: false,
              apiKey: SECRET,
            },
          },
        },
      },
      {
        id: 'cond_1',
        type: 'condition',
        position: { x: 250, y: 0 },
        data: {
          label: 'Abstain Gate',
          type: 'condition',
          status: 'idle',
          inputs: {},
          outputs: {},
          config: {
            conditions: [
              {
                id: 'rule_abstain',
                variable: '{{knowledge_1.abstained}}',
                operator: 'equals',
                value: 'true',
                targetHandle: 'abstain_branch',
              },
            ],
            defaultBranch: 'answer_branch',
          },
        },
      },
      {
        id: 'prompt_refusal',
        type: 'prompt',
        position: { x: 500, y: -80 },
        data: {
          label: 'Safe Refusal',
          type: 'prompt',
          status: 'idle',
          inputs: {
            template: 'INSUFFICIENT_EVIDENCE: {{knowledge_1.abstain_reason}}',
          },
          outputs: {},
          config: {},
        },
      },
      {
        id: 'prompt_answer',
        type: 'prompt',
        position: { x: 500, y: 80 },
        data: {
          label: 'Grounded Answer',
          type: 'prompt',
          status: 'idle',
          inputs: {
            template: 'ANSWER_WITH_CONTEXT: {{knowledge_1.context}}',
          },
          outputs: {},
          config: {},
        },
      },
    ];

    const edges: WorkflowEdge[] = [
      { id: 'e1', source: 'knowledge_1', target: 'cond_1' },
      { id: 'e2', source: 'cond_1', sourceHandle: 'abstain_branch', target: 'prompt_refusal' },
      { id: 'e3', source: 'cond_1', sourceHandle: 'answer_branch', target: 'prompt_answer' },
    ];

    const graph: WorkflowGraph = { nodes, edges };
    const events: Array<{ type: string; payload?: Record<string, unknown> }> = [];

    for await (const event of engine.executeWorkflow(graph, {
      context: { knowledgeAdapter: adapter },
    })) {
      events.push(event as { type: string; payload?: Record<string, unknown> });
    }

    const kbComplete = events.find(
      (e) => e.type === 'NODE_COMPLETE' && e.payload?.['nodeId'] === 'knowledge_1',
    );
    assert.ok(kbComplete, 'knowledge_1 must complete');
    const kbOut = kbComplete.payload?.['output'] as Record<string, unknown>;
    assert.strictEqual(kbOut['abstained'], true);
    assert.strictEqual(kbOut['abstain_reason'], 'no_query_match');
    assert.deepStrictEqual(kbOut['chunks'], []);
    assert.ok(!JSON.stringify(kbOut).includes(SECRET), 'Secret must never leak into node output');

    const condComplete = events.find(
      (e) => e.type === 'NODE_COMPLETE' && e.payload?.['nodeId'] === 'cond_1',
    );
    assert.ok(condComplete, 'cond_1 must complete');
    assert.strictEqual(
      (condComplete.payload?.['output'] as Record<string, unknown>)['activeBranch'],
      'abstain_branch',
    );

    const refusalComplete = events.find(
      (e) => e.type === 'NODE_COMPLETE' && e.payload?.['nodeId'] === 'prompt_refusal',
    );
    assert.ok(refusalComplete, 'Safe refusal branch must execute');
    assert.strictEqual(
      (refusalComplete.payload?.['output'] as Record<string, unknown>)['promptText'],
      'INSUFFICIENT_EVIDENCE: no_query_match',
    );

    const answerComplete = events.find(
      (e) => e.type === 'NODE_COMPLETE' && e.payload?.['nodeId'] === 'prompt_answer',
    );
    assert.strictEqual(answerComplete, undefined, 'Answer branch must be skipped on abstention');
  });
});
