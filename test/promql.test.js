import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSourceMatchers, endpointMatches } from '../src/promql.js';

const L = 'source';

test('queries without the source label are untouched', () => {
  const q = 'sum by (job) (rate(http_requests_total{code="500"}[5m]))';
  assert.deepEqual(extractSourceMatchers(q, L), { query: q, selectors: [] });
});

test('lifts an equality matcher and keeps the rest', () => {
  const r = extractSourceMatchers('rate(http_requests_total{source="prod", code="500"}[5m])', L);
  assert.equal(r.query, 'rate(http_requests_total{code="500"}[5m])');
  assert.deepEqual(r.selectors, [[{ op: '=', value: 'prod' }]]);
});

test('metric with only a source matcher becomes an empty selector', () => {
  assert.equal(extractSourceMatchers('up{source="a"}', L).query, 'up{}');
});

test('bare selector keeps selecting everything', () => {
  assert.equal(extractSourceMatchers('{source="a"}', L).query, '{__name__=~".+"}');
  assert.equal(extractSourceMatchers('count({source="a", job="x"})', L).query, 'count({job="x"})');
});

test('strings containing braces and the label name are not touched', () => {
  const q = 'label_replace(up{source=~"p.*"}, "x", "{source=\\"no\\"}", "", "")';
  const r = extractSourceMatchers(q, L);
  assert.equal(r.query, 'label_replace(up{}, "x", "{source=\\"no\\"}", "", "")');
  assert.deepEqual(r.selectors, [[{ op: '=~', value: 'p.*' }]]);
});

test('other labels that end with the same name are kept', () => {
  const q = 'up{data_source="a", resource="b"}';
  assert.deepEqual(extractSourceMatchers(q, L), { query: q, selectors: [] });
});

test('single-quoted and backtick values', () => {
  assert.deepEqual(extractSourceMatchers("up{source='a'}", L).selectors, [[{ op: '=', value: 'a' }]]);
  assert.deepEqual(extractSourceMatchers('up{source!~`b|c`}', L).selectors, [[{ op: '!~', value: 'b|c' }]]);
});

test('endpoint selection semantics', () => {
  const one = [[{ op: '=', value: 'a' }]];
  assert.equal(endpointMatches([], 'z'), true);
  assert.equal(endpointMatches(one, 'a'), true);
  assert.equal(endpointMatches(one, 'b'), false);
  const re = [[{ op: '=~', value: 'prod-.*' }, { op: '!=', value: 'prod-x' }]];
  assert.equal(endpointMatches(re, 'prod-a'), true);
  assert.equal(endpointMatches(re, 'prod-x'), false);
  assert.equal(endpointMatches(re, 'dev'), false);
  // Several selectors: union.
  const union = [[{ op: '=', value: 'a' }], [{ op: '=', value: 'b' }]];
  assert.equal(endpointMatches(union, 'b'), true);
  assert.equal(endpointMatches(union, 'c'), false);
});

test('regex is fully anchored like Prometheus', () => {
  assert.equal(endpointMatches([[{ op: '=~', value: 'prod' }]], 'prod-tw'), false);
});
