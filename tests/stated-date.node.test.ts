/**
 * @file    tests/stated-date.node.test.ts
 * @description
 *   Unit tests for deterministic document/chunk stated_date extraction:
 *     - YAML Front Matter precedence & date normalization
 *     - Line-start temporal directives (EN & ZH)
 *     - Markdown headings (# ~ ###) & filename dates
 *     - Strict negative constraints (prose mentions must NOT be extracted)
 *     - Invalid calendar dates & ReDoS immunity on huge pathological strings
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractStatedDate } from '../src/services/search/stated-date.ts';

describe('extractStatedDate — Deterministic Temporal Provenance Parser', () => {
  it('extracts date from YAML Front Matter with key precedence (effective_date/updated > date)', () => {
    const doc = [
      '---',
      'title: API Rate Limit Policy',
      'date: 2024-01-15',
      'updated: "2026/10/5"',
      '---',
      '# Rate Limits',
      'As of 2025-06-01, limit is 100 rpm.',
    ].join('\n');

    const res = extractStatedDate(doc, 'policy-2023-01-01.md');
    assert.deepStrictEqual(res, {
      stated_date: '2026-10-05',
      stated_date_source: 'frontmatter',
    });
  });

  it('extracts effective_date and ISO timestamp values from YAML Front Matter', () => {
    const doc = [
      '---',
      'effective_date: 2026-11-01T00:00:00Z',
      '---',
      'Body content here.',
    ].join('\n');

    const res = extractStatedDate(doc);
    assert.deepStrictEqual(res, {
      stated_date: '2026-11-01',
      stated_date_source: 'frontmatter',
    });
  });

  it('extracts line-start English and Chinese temporal directives', () => {
    const enDoc = '> **As of 2026-10-15**, all endpoints require TLS 1.3.\n\nDetails follow.';
    assert.deepStrictEqual(extractStatedDate(enDoc), {
      stated_date: '2026-10-15',
      stated_date_source: 'directive',
    });

    const enUpdated = 'Updated: Oct 9, 2026\n\nNew retention window is 30 days.';
    assert.deepStrictEqual(extractStatedDate(enUpdated), {
      stated_date: '2026-10-09',
      stated_date_source: 'directive',
    });

    const zhAsOf = '截至 2026年10月15日，免费版配额调整为每日 500 次。';
    assert.deepStrictEqual(extractStatedDate(zhAsOf), {
      stated_date: '2026-10-15',
      stated_date_source: 'directive',
    });

    const zhUpdated = '- 更新于：2026-08-03\n- 适用范围：全量节点';
    assert.deepStrictEqual(extractStatedDate(zhUpdated), {
      stated_date: '2026-08-03',
      stated_date_source: 'directive',
    });
  });

  it('extracts explicit date from Markdown headings (# ~ ###) when no frontmatter/directive exists', () => {
    const doc = '## 生产发布规范 (2026-09-20)\n\n本规范适用于全部微服务。';
    assert.deepStrictEqual(extractStatedDate(doc, 'spec-2025-01-01.md'), {
      stated_date: '2026-09-20',
      stated_date_source: 'heading',
    });
  });

  it('falls back to filename date when content has no explicit stated date', () => {
    const doc = 'This document describes the cache invalidation strategy.';
    assert.deepStrictEqual(extractStatedDate(doc, 'release_notes_2026_11_12.md'), {
      stated_date: '2026-11-12',
      stated_date_source: 'filename',
    });
  });

  it('NEGATIVE CONSTRAINT: strictly ignores historical years and inline dates in ordinary body prose', () => {
    const zhProse =
      '早在 2019 年我们曾尝试过基于轮询的调度方案，并在 2020年05月12日 进行了内部压测，但最终放弃。';
    assert.deepStrictEqual(extractStatedDate(zhProse, 'architecture.md'), {});

    const enProse =
      'We originally launched the legacy gateway on 2019-04-18 and deprecated it in 2022. This paragraph has no header date.';
    assert.deepStrictEqual(extractStatedDate(enProse, 'gateway.md'), {});

    // Dates inside fenced code blocks must also be ignored
    const codeFenceDoc = '```yaml\ndate: 2025-01-01\nAs of 2025-01-01\n```\nPlain prose.';
    assert.deepStrictEqual(extractStatedDate(codeFenceDoc), {});

    // Bare 8-digit IDs in filenames must not be misread as dates
    assert.deepStrictEqual(extractStatedDate('No date here.', 'ticket_20261015_dump.txt'), {});
  });

  it('rejects impossible calendar dates like Feb 30 or month 13', () => {
    const invalidDoc = '---\ndate: 2026-02-30\n---\nUpdated: 2026-13-01\n# Release 2026-04-31';
    assert.deepStrictEqual(extractStatedDate(invalidDoc, 'bad-2026-02-29.md'), {});
  });

  it('is immune to ReDoS on pathological megabyte strings and finishes within 50ms', () => {
    const pathological =
      'As of ' +
      ' '.repeat(100_000) +
      '2026-'.repeat(50_000) +
      '\n' +
      '**** '.repeat(50_000) +
      '\n# ' +
      'a'.repeat(200_000);

    const start = performance.now();
    const res = extractStatedDate(pathological, 'x'.repeat(50_000));
    const elapsed = performance.now() - start;

    assert.deepStrictEqual(res, {});
    assert.ok(elapsed < 50, `Expected < 50ms on pathological input, took ${elapsed.toFixed(2)}ms`);
  });
});
