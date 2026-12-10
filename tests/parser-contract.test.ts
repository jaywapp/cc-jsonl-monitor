import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { parseFile } from '../server/parser.js';
import { parseLines, type ParsedFile } from '../shared/parser';
import { analyzeFile } from '../shared/analysis';
import { blobLines } from '../src/browser/filesystem';
import * as serverParser from '../server/parser.js';

// Contract between the local server path (readLines) and the Chrome extension path (blobLines):
// both feed the same shared parseLines, so the same bytes must give the same normalized model.
const DIR = 'samples/contract';
const NAMES = ['normal', 'unknown-events', 'missing-fields', 'corrupted', 'partial-tail'];
const path = (name: string) => `${DIR}/${name}.jsonl`;

const viaServer = (name: string) => parseFile(path(name), 'contract');
async function viaBrowser(name: string, chunkSize = 0): Promise<ParsedFile> {
  const bytes = new Uint8Array(await readFile(path(name)));
  const blob = new Blob([bytes]);
  if (chunkSize) Object.defineProperty(blob, 'stream', { value: () => new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
    controller.close();
  } }) });
  return parseLines(blobLines(blob), 'contract');
}
const analyze = (parsed: ParsedFile) => analyzeFile({ revision: 'v1', parsed }, 'v1');

test('server entry point re-exports the shared parser limits and event kinds', async () => {
  const shared = await import('../shared/parser');
  assert.equal(serverParser.LIMITS, shared.LIMITS);
  assert.equal(serverParser.EVENT_KINDS, shared.EVENT_KINDS);
});

for (const name of NAMES) {
  test(`contract sample "${name}" normalizes identically on server and browser paths`, async () => {
    const server = await viaServer(name);
    assert.deepEqual(await viaBrowser(name), server);
    for (const chunkSize of [1, 7, 64]) assert.deepEqual(await viaBrowser(name, chunkSize), server, `chunk size ${chunkSize}`);
    assert.deepEqual(analyze(await viaBrowser(name)), analyze(server));
  });
}

test('normal log is parsed, linked and analyzed without diagnostics', async () => {
  const parsed = await viaServer('normal');
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.pendingTail, false);
  assert.deepEqual(parsed.sessionIds, ['contract-normal']);
  assert.deepEqual(parsed.cwdPaths, ['/demo/contract']);
  assert.equal(parsed.counts.tool_use, 2);
  assert.equal(parsed.counts.tool_result, 2);
  assert.equal(parsed.counts.unknown, 0);
  assert.ok(parsed.events.filter(event => event.kind === 'tool_use' || event.kind === 'tool_result').every(event => event.linkState === 'linked'));
  assert.equal(parsed.events.filter(event => event.isError).length, 1);
  const report = analyze(parsed);
  assert.equal(report.toolCalls, 2);
  assert.equal(report.errors, 1);
  assert.equal(report.missingSessions, 0);
  assert.equal(report.missingTimes, 0);
});

test('unknown event types and extra fields do not stop session analysis', async () => {
  const parsed = await viaServer('unknown-events');
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.counts.unknown, 3);
  // Known events around the unknown ones keep their meaning and links.
  assert.equal(parsed.counts.user, 1);
  assert.equal(parsed.counts.assistant, 1);
  const call = parsed.events.find(event => event.kind === 'tool_use');
  const reply = parsed.events.find(event => event.kind === 'tool_result');
  assert.equal(call?.toolName, 'Bash');
  assert.equal(call?.linkState, 'linked');
  assert.equal(reply?.linkedEventId, call?.id);
  const report = analyze(parsed);
  assert.equal(report.toolCalls, 1);
  assert.equal(report.totalEvents, parsed.events.length);
});

test('records with missing fields degrade to safe defaults instead of failing', async () => {
  const parsed = await viaServer('missing-fields');
  assert.equal(parsed.diagnostics.length, 0, 'valid JSON with missing fields is not a corrupted record');
  assert.equal(parsed.events.length, 11);
  // Non-object JSON values (array, string, number, null) become unknown events.
  assert.deepEqual(parsed.events.filter(event => event.line >= 7 && event.line <= 10).map(event => event.kind), ['unknown', 'unknown', 'unknown', 'unknown']);
  // Invalid timestamp is ignored rather than kept as a bogus date.
  assert.equal(parsed.events.find(event => event.line === 4)?.timestamp, null);
  // Tool calls or results without an id or session cannot be linked and are marked missing.
  for (const line of [4, 5, 11]) assert.equal(parsed.events.find(event => event.line === line)?.linkState, 'missing', `line ${line}`);
  assert.equal(parsed.events.find(event => event.line === 4)?.toolName, 'Bash');
  assert.equal(parsed.events.find(event => event.line === 5)?.toolName, 'unknown');
  const report = analyze(parsed);
  assert.ok(report.missingSessions > 0);
  assert.ok(report.missingTimes > 0);
});

test('corrupted lines are reported by line number and valid records are kept', async () => {
  const parsed = await viaServer('corrupted');
  assert.deepEqual(parsed.diagnostics.map(diagnostic => diagnostic.line), [2, 3, 4]);
  assert.equal(parsed.pendingTail, false);
  assert.deepEqual(parsed.events.map(event => [event.line, event.kind]), [[1, 'user'], [5, 'user'], [6, 'assistant']]);
  assert.equal(analyze(parsed).diagnostics, 3);
});

test('an incomplete last line is pending, not a diagnostic, and earlier records are intact', async () => {
  const parsed = await viaServer('partial-tail');
  assert.equal(parsed.pendingTail, true);
  assert.equal(parsed.diagnostics.length, 0);
  assert.deepEqual(parsed.events.map(event => event.line), [1, 2]);
  assert.equal(analyze(parsed).pendingTail, true);
});

test('a complete final line without newline is parsed, a corrupt one without newline is pending only if incomplete', async () => {
  const cases: [string, number, boolean, number][] = [
    ['{"type":"user","sessionId":"s","content":"a"}', 1, false, 0],
    ['{"type":"user","sessionId":"s","content":"a"}\n{"type":"user","sessionId":"s","content":"b"}', 2, false, 0],
    ['{"type":"user","sessionId":"s","content":"a"}\n{"type":"user","sessionId":"s","content":', 1, true, 0],
    ['{"type":"user","sessionId":"s","content":"a"}\nnot json at all', 1, false, 1],
  ];
  for (const [text, events, pendingTail, diagnostics] of cases) {
    const parsed = await parseLines(blobLines(new Blob([text])), 'tail');
    assert.deepEqual([parsed.events.length, parsed.pendingTail, parsed.diagnostics.length], [events, pendingTail, diagnostics], text);
  }
});

test('contract samples contain only synthetic data', async () => {
  const files = (await readdir(DIR)).filter(file => file.endsWith('.jsonl'));
  assert.deepEqual(files.map(file => file.replace(/\.jsonl$/, '')).sort(), [...NAMES].sort());
  const forbidden: [string, RegExp][] = [
    ['email address', /[\w.+-]+@[\w-]+\.[\w.-]+/],
    ['API key or token', /\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_|xox[bap]-|AKIA[0-9A-Z]{8,}|eyJ[A-Za-z0-9_-]{10,}\.)/],
    ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY/],
    ['real user home path', /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)/i],
    ['IP address', /\b\d{1,3}(\.\d{1,3}){3}\b/],
  ];
  for (const file of files) {
    const content = await readFile(`${DIR}/${file}`, 'utf8');
    for (const [label, pattern] of forbidden) assert.ok(!pattern.test(content), `${file} contains ${label}`);
    for (const match of content.matchAll(/"cwd":"([^"]*)"|"file_path":"([^"]*)"/g)) {
      assert.match(match[1] ?? match[2], /^\/demo\//, `${file} uses a non-demo path`);
    }
  }
});
