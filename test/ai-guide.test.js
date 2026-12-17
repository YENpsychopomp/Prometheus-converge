import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAiGuide, familiesOf } from '../public/js/ai-guide.js';
import { extractSourceMatchers, endpointMatches } from '../src/promql.js';

const settings = { sourceLabel: 'source', injectSourceLabel: true, partialResponse: true };
const ep = (name, tags = []) => ({ name, tags, description: '', enabled: true });

// Shaped like a real setup: a gateway with node_exporter, GPU servers with vLLM, one server down.
const nodeNames = ['node_cpu_seconds_total', 'node_memory_MemAvailable_bytes', 'node_memory_MemTotal_bytes', 'node_filesystem_avail_bytes', 'node_filesystem_size_bytes', 'node_network_receive_bytes_total', 'node_network_transmit_bytes_total', 'node_load1',
  ...Array.from({ length: 300 }, (_, i) => `node_extra_metric_${i}`)];
const promNames = Array.from({ length: 200 }, (_, i) => `prometheus_internal_${i}`);
const catalog = {
  'ai-proxy': { ok: true, names: [...nodeNames, ...promNames, 'up', 'go_goroutines', 'litellm_requests_metric_total', 'litellm_spend_metric_total'] },
  h200_1: { ok: true, names: ['vllm:num_requests_running', 'vllm:generation_tokens_total', 'vllm:e2e_request_latency_seconds_bucket', 'DCGM_FI_DEV_GPU_UTIL', 'up', ...promNames] },
  h200_2: { ok: false, error: '連線被拒絕', names: [] },
};
const endpoints = [ep('ai-proxy'), ep('h200_1', ['gpu']), ep('h200_2', ['gpu'])];
const text = buildAiGuide({ url: 'https://example.com/converge', settings, endpoints, catalog });

test('host metrics are listed under the endpoint that has them, even with hundreds of other metrics', () => {
  const section = text.slice(text.indexOf('### ai-proxy'), text.indexOf('### h200_1'));
  assert.match(section, /`node_\*`（308 個）：主機的 CPU、記憶體/);
  assert.match(section, /node_cpu_seconds_total/);
  // Domain families come before Prometheus internals.
  assert.ok(section.indexOf('node_*') < section.indexOf('prometheus_*'));
});

test('unreachable endpoints are reported, not silently dropped', () => {
  assert.match(text, /### h200_2\n\n目前讀不到這個端點的指標：連線被拒絕/);
});

test('recipes target only the endpoints that have the metrics', () => {
  const cpu = /CPU 使用率（%）：`([^`]+)`/.exec(text)[1];
  assert.equal(cpu, '100 * (1 - avg by (source, instance) (rate(node_cpu_seconds_total{mode="idle", source="ai-proxy"}[5m])))');
  const { selectors } = extractSourceMatchers(cpu, 'source');
  assert.equal(endpointMatches(selectors, 'ai-proxy'), true);
  assert.equal(endpointMatches(selectors, 'h200_1'), false);

  const mem = /記憶體使用率（%）：`([^`]+)`/.exec(text)[1];
  assert.equal(extractSourceMatchers(mem, 'source').selectors.length, 2);

  assert.match(text, /vllm:generation_tokens_total\{source="h200_1"\}/);
  assert.match(text, /DCGM_FI_DEV_GPU_UTIL\{source="h200_1"\}/);
});

test('no recipe refers to a metric that does not exist', () => {
  assert.doesNotMatch(text, /DCGM_FI_DEV_FB_USED/);
  assert.doesNotMatch(text, /vllm:num_requests_waiting/);
  assert.doesNotMatch(text, /http_requests_total/);
});

test('full name lists are per endpoint and only when asked', () => {
  assert.doesNotMatch(text, /## 完整指標名稱/);
  const full = buildAiGuide({ url: 'u', settings, endpoints, catalog, includeNames: true });
  assert.match(full, /## 完整指標名稱（依端點）\n\n### ai-proxy/);
  assert.match(full, /### h200_1\n\n```text\nDCGM_FI_DEV_GPU_UTIL/);
});

test('family labels keep the separator', () => {
  const { main } = familiesOf(['vllm:a', 'vllm:b', 'vllm:c', 'node_a', 'node_b', 'node_c', 'up']);
  assert.deepEqual(main.map((f) => f.label), ['node_*', 'vllm:*', 'up']);
});
