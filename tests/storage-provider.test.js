import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveSummaryPrompt } from '../scripts/summary.js';
import { requestSummary, retryPlan, validateProviderConfig, ProviderAuthError, ProviderError, safeReason, timeoutSeconds, REASONING_EFFORTS, failureReceipt, failureReason, failureStructure, legacyFailureReason } from '../scripts/provider.js';

const sections = [
  { id: 0, kind: 'common', title: '', text: 'Use {{0}}.' },
  { id: 1, kind: 'outcome', title: 'Failure', text: 'Use {{1}}.' },
];
const content = { sections, context: [{ id: '{{0}}', type: 'UUID', label: 'Force Barrage' }, { id: '{{1}}', type: 'UUID', label: 'Shield' }], tokens: ['private-token'], hash: 'private-hash', text: 'private-source' };
const value = { sections: [{ id: 0, role: 'mechanics', bullets: ['Use {{0}}.'] }, { id: 1, role: 'outcome', bullets: ['Use {{1}}.'] }] };
const wire = { sections: [{ id: 0, role: 'mechanics', bullets: ['Use [LINK_0_FORCE_BARRAGE].'] }, { id: 1, role: 'outcome', bullets: ['Use [LINK_1_SHIELD].'] }] };
const swapped = { sections: [{ id: 0, role: 'mechanics', bullets: ['Both {{0}} {{1}}.'] }, { id: 1, role: 'outcome', bullets: ['Failure.'] }] };
const config = { url: 'https://example.invalid/v1/chat/completions', model: 'synthetic', key: 'synthetic-secret', summaryPrompt: 'Use short bullets.' };
const response = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });

test('outbound system prompt keeps mechanical rules when custom style replaces the default', async t => {
  const prompts = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const [system] = JSON.parse(options.body).messages;
    assert.equal(system.role, 'system');
    prompts.push(system.content);
    return response(JSON.stringify(wire));
  });
  await requestSummary(content, { ...config, summaryPrompt: undefined });
  await requestSummary(content, config);

  const [style, shared] = prompts[0].split('\n\n');
  assert.ok(style.includes('give unrelated rules separate bullets'));
  assert.ok(style.includes('qualifications with their parent'));
  assert.ok(style.includes('40–45% fewer words than the source where useful, not a limit'));
  assert.ok(style.includes('one subject, duration or label'));
  assert.equal(prompts[1], config.summaryPrompt + '\n\n' + shared);
  for (const phrase of [
    'actor, actual target, beneficiary and decision maker', 'only play-relevant sensory details and appearance choices', 'including parenthetical traits', 'whose level or rank is used', 'what each calculation measures',
    'timing', 'thresholds', 'negations', 'exceptions', 'heightening replaces or adds',
    'resets, disruption, suppression and conditional inaction', 'Reserve Ends: for what actually ends',
    'conditions by name', 'never by list index or by repeating placeholders', 'exactly once in its own source section',
  ]) assert.ok(shared.includes(phrase), phrase);
});

test('provider usage is reported only for valid token counts, including unsuccessful model replies', async t => {
  let usage, finish = 'stop';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ usage, choices: [{ message: { content: JSON.stringify(wire) }, finish_reason: finish }] }));
  const settings = { ...config, onUsage: counts => calls.push(counts) };
  for (usage of [undefined, {}, { prompt_tokens: 2 }, { prompt_tokens: -1, completion_tokens: 1 }, { prompt_tokens: 2, completion_tokens: '3' }]) {
    assert.deepEqual(await requestSummary(content, settings), value);
  }
  assert.deepEqual(calls, []);
  usage = { prompt_tokens: 0, completion_tokens: 8, total_tokens: 8 };
  assert.deepEqual(await requestSummary(content, settings), value);
  finish = 'length';
  await assert.rejects(requestSummary(content, settings), error => error.category === 'incomplete');
  assert.deepEqual(calls, [{ inputTokens: 0, outputTokens: 8 }, { inputTokens: 0, outputTokens: 8 }]);
});

test('provider config accepts only safe endpoints and does not expose invalid values', () => {
  for (const url of ['https://example.invalid/v1/chat/completions', 'http://localhost:8080/chat', 'http://127.2.3.4/chat', 'http://[::1]:8080/chat']) {
    assert.equal(validateProviderConfig({ ...config, url }).url, url);
  }
  for (const url of ['http://example.invalid', 'http://localhost.example.invalid', 'http://192.168.1.1', 'https://user:secret@example.invalid', 'file:///secret', 'not a url', 'https://example.invalid/#secret']) {
    assert.throws(() => validateProviderConfig({ ...config, url }), error => !error.message.includes('secret') && !error.message.includes(url));
  }
  assert.throws(() => validateProviderConfig({ ...config, key: 'secret\n' }), /valid provider API key/);
  assert.throws(() => validateProviderConfig({ ...config, model: ' ' }), /provider model/);
  assert.throws(() => validateProviderConfig({ ...config, summaryPrompt: 42 }), /prompt/);
});

test('provider omits default effort and passes every supported explicit effort', async t => {
  assert.deepEqual(REASONING_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify(wire)));
  for (const reasoningEffort of [undefined, '', ...REASONING_EFFORTS]) {
    const settings = { ...config, reasoningEffort };
    assert.equal(validateProviderConfig(settings).reasoningEffort || '', reasoningEffort || '');
    assert.deepEqual(await requestSummary(content, settings), value);
    const body = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), Boolean(reasoningEffort));
    assert.equal(body.reasoning_effort, reasoningEffort || undefined);
    assert.doesNotMatch(JSON.stringify(body), /synthetic-secret|private-token|private-hash|private-source|https:\/\//);
  }
});

test('invalid reasoning effort is rejected before fetch without revealing its value', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not fetch'); });
  for (const reasoningEffort of ['synthetic-secret', 'LOW', ' low ', ' ', null, 1, {}, ['low']]) {
    const settings = { ...config, reasoningEffort };
    assert.throws(() => validateProviderConfig(settings), error => /effort/i.test(error.message) && !error.message.includes('synthetic-secret'));
    await assert.rejects(requestSummary(content, settings), error => error instanceof ProviderError && !error.retryable && !error.message.includes('synthetic-secret'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('explicit effort rejection is safe, actionable and never retryable', async t => {
  let status;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('synthetic-secret hidden-server-detail', { status, headers: { 'Retry-After': '3' } }));
  const debug = t.mock.method(console, 'debug', () => {});
  for (status of [400, 422]) {
    await assert.rejects(requestSummary(content, { ...config, reasoningEffort: 'max', debugLogging: true }), error => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.category, 'effort');
      assert.equal(error.status, status);
      assert.equal(error.retryable, false);
      assert.match(safeReason(error), /may not support/i);
      assert.match(safeReason(error), /Provider default/);
      assert.doesNotMatch(error.message + safeReason(error), /synthetic-secret|hidden-server-detail/);
      return true;
    });
    assert.equal(JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).reasoning_effort, 'max');
    assert.deepEqual(Object.keys(debug.mock.calls.at(-1).arguments[1]), ['category', 'status', 'attempt', 'elapsedMs']);
    assert.equal(debug.mock.calls.at(-1).arguments[1].category, 'effort');
    await assert.rejects(requestSummary(content, config), error => error.category === 'http' && !error.retryable);
  }
  assert.equal(fetch.mock.callCount(), 4, 'no retry or fallback requests');
  assert.doesNotMatch(JSON.stringify(debug.mock.calls.map(call => call.arguments)), /synthetic-secret|hidden-server-detail/);
});

test('provider sends only safe sections and context with effective prompt, validates section boundaries', async t => {
  let result = wire;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, config.url);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, `Bearer ${config.key}`);
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.model, config.model);
    assert.deepEqual(body.messages, [{ role: 'system', content: effectiveSummaryPrompt(config.summaryPrompt) }, { role: 'user', content: JSON.stringify({ sections: sections.map((s, i) => ({ ...s, text: wire.sections[i].bullets[0] })), context: content.context.map((c, i) => ({ ...c, id: i === 0 ? '[LINK_0_FORCE_BARRAGE]' : '[LINK_1_SHIELD]' })) }) }]);
    assert.equal(body.max_tokens, 8192);
    return response(JSON.stringify(result));
  });
  assert.deepEqual(await requestSummary(content, config), value);
  for (const token of ['[LINK_1_SHIELD]', '[LINK_0_SHIELD]', '{{0}}', '[LINK_0_FORCE_BARRAGE', 'LINK_0_FORCE_BARRAGE', '[LINK_9_INVENTED]', '[LINK_0_FORCE_BARRAGE](url)', '@UUID[LINK_0_FORCE_BARRAGE]', '[LINK_0_FORCE_BARRAGE] [LINK_0_FORCE_BARRAGE]', '']) {
    result = { sections: [{ id: 0, role: 'mechanics', bullets: [`Use ${token}.`] }, wire.sections[1]] };
    await assert.rejects(requestSummary(content, config), error => error.category === (token.includes('](') || token.startsWith('@') ? 'structure' : 'placeholders'));
  }
  assert.equal(fetch.mock.callCount(), 11);
});

test('semantic transport reverses only within a section and keeps source IDs private', async t => {
  const raw = { sections: [{ id: 0, kind: 'common', title: '', text: 'Like {{0}}, blocked by {{1}}. {{2}}.' }],
    context: [...content.context, { id: '{{2}}', type: 'UUID', label: 'Slowed 1' }],
    tokens: [{ type: 'UUID', value: 'Compendium.synthetic.Item.Force Barrage' }, { type: 'UUID', value: 'Compendium.synthetic.Item.Shield' }, { type: 'UUID', value: 'Compendium.synthetic.conditionitems.Item.abcdefghijklmnop' }] };
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages } = JSON.parse(options.body);
    const data = JSON.parse(messages[1].content);
    assert.deepEqual(data.context.map(c => c.id), ['[LINK_0_FORCE_BARRAGE]', '[LINK_1_SHIELD]', '[CONDITION_2_SLOWED_1]']);
    assert.doesNotMatch(JSON.stringify(data), /\{\{|abcdefghijklmnop|Compendium/);
    return response(JSON.stringify({ sections: [{ id: 0, role: 'mechanics', bullets: ['Blocked by [LINK_1_SHIELD] like [LINK_0_FORCE_BARRAGE]. [CONDITION_2_SLOWED_1].'] }] }));
  });
  assert.deepEqual(await requestSummary(raw, config), { sections: [{ id: 0, role: 'mechanics', bullets: ['Blocked by {{1}} like {{0}}. {{2}}.'] }] });
});

test('29 missing semantic tokens report counts only and permit one corrected result', async t => {
  const context = Array.from({ length: 29 }, (_, i) => ({ id: `{{${i}}}`, type: 'UUID', label: `Rule ${i}` }));
  const sections = [{ id: 0, kind: 'common', title: '', text: context.map(c => c.id).join(' ') }];
  let calls = 0, plan;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { messages, reasoning_effort } = JSON.parse(options.body);
    assert.equal(reasoning_effort, 'high');
    const data = JSON.parse(messages[1].content);
    if (++calls === 1) return response(JSON.stringify({ sections: [{ id: 0, role: 'mechanics', bullets: ['Private model prose.'] }] }));
    assert(messages[0].content.endsWith(JSON.stringify([{ id: 0, slots: data.context.map((_, index) => index) }])));
    assert.match(messages[0].content, /Keep original and flavor bullets empty.*preserving document link order/);
    assert.doesNotMatch(messages[0].content, /Private model prose|LINK_0_RULE/);
    assert.match(messages[0].content, /"issue":"missing","section":0/);
    return response(JSON.stringify({ sections: [{ id: 0, role: 'mechanics', bullets: [data.sections[0].text] }] }));
  });
  const settings = { ...config, reasoningEffort: 'high' };
  await assert.rejects(requestSummary({ sections, context }, settings), error => {
    plan = retryPlan(error, 2000);
    assert.deepEqual(error.counts, { missing: 29, duplicate: 0, unexpected: 0 });
    assert.doesNotMatch(error.message, /Private model prose/);
    return error.category === 'placeholders';
  });
  assert.equal(calls, 1, 'provider never retries on its own');
  assert.deepEqual(await requestSummary({ sections, context }, settings, undefined, 2, plan.correction), { sections: [{ id: 0, role: 'mechanics', bullets: [sections[0].text] }] });
});

test('provider rejects malformed, ungrounded, redirected, oversized and failed responses without leaking details', async t => {
  const secretFreeError = error => error instanceof Error && !/synthetic-secret|hidden-server-detail/.test(error.message);
  let send;
  const fetch = t.mock.method(globalThis, 'fetch', () => send());
  for (const malformed of ['```json\n[]\n```', '"hidden-server-detail"', '["not in narrative"]', '[null]', '[{"clause":"x"}]']) {
    send = () => response(malformed);
    await assert.rejects(requestSummary(content, config), secretFreeError);
  }
  for (const handler of [
    () => response('[]', 'length'),
    () => new Response('hidden-server-detail', { status: 401 }),
    () => new Response('hidden-server-detail'),
    () => Response.json({ choices: { 0: { message: { content: '[]' } } } }),
    () => new Response('x'.repeat(128 * 1024 + 1)),
    () => ({ ok: true, redirected: true }),
    () => { throw new Error('synthetic-secret hidden-server-detail'); },
  ]) {
    send = handler;
    await assert.rejects(requestSummary(content, config), secretFreeError);
  }
  const calls = fetch.mock.callCount();
  await assert.rejects(requestSummary(content, { ...config, url: 'http://example.invalid' }));
  assert.equal(fetch.mock.callCount(), calls);
});

test('provider key is optional and authentication failures are safe and distinguishable', async t => {
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return status === 200 ? response(JSON.stringify(wire)) : new Response('hidden-server-detail', { status });
  });
  const noKey = { ...config, key: undefined };
  assert.deepEqual(await requestSummary(content, noKey), value);
  for (status of [401, 403]) {
    await assert.rejects(requestSummary(content, noKey), error => error instanceof ProviderAuthError && !error.message.includes('hidden-server-detail'));
  }
});

test('typed provider reasons, timeout bounds and metadata-only diagnostics', async t => {
  assert.deepEqual([undefined, 1, 60, 999, NaN].map(timeoutSeconds), [60, 5, 60, 180, 60]);
  let send;
  t.mock.method(globalThis, 'fetch', () => send());
  const debug = t.mock.method(console, 'debug', () => {});
  const detail = '<img src=x> hidden-server-detail synthetic-secret https://example.invalid';
  const cases = [
    ...[401, 403, 400, 408, 429, 502].map((status, i) => [() => new Response(detail, { status, headers: { 'Retry-After': '3' } }), ['auth', 'auth', 'http', 'timeout', 'rate', 'server'][i], i >= 3, status, status, ['denied access', 'denied access', 'rejected the request', 'reported a request timeout', 'rate limit', 'server error'][i]]),
    [() => { throw new Error(detail); }, 'network', true, undefined, undefined, 'Fetch failed without an HTTP response'],
    [() => new Response(new ReadableStream({ start(stream) { stream.error(new Error(detail)); } })), 'network', true, undefined, 200, 'response could not be read'],
    [() => new Response(detail), 'json', true, undefined, 200, 'Malformed provider response JSON'],
    [() => response('['), 'json', true, undefined, 200, 'Malformed model JSON'],
    [() => response('[]', 'length'), 'incomplete', true, undefined, 200, 'incomplete or truncated'],
    [() => Response.json({ choices: [{}] }), 'incomplete', true, undefined, 200, 'missing text'],
    [() => response(' '), 'incomplete', true, undefined, 200, 'empty completion message'],
    [() => Response.json({ choices: [] }), 'structure', true, undefined, 200, 'missing a completion choice'],
    [() => new Response('x'.repeat(128 * 1024 + 1)), 'oversized', true, undefined, 200, 'exceeded the size limit'],
    [() => response(JSON.stringify([detail])), 'structure', true, undefined, 200, 'sections array'],
  ];
  for (const [handler, category, retryable, status, observed, label] of cases) {
    send = handler;
    await assert.rejects(requestSummary(content, { ...config, debugLogging: true }), error => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.category, category);
      assert.equal(error.status, status);
      assert.equal(error.retryable, retryable);
      if (status === 429) assert.equal(error.retryAfter, 3000);
      const reason = safeReason(error);
      assert.equal(error.observedStatus, observed);
      assert.equal(/^HTTP (\d+):/.exec(reason)?.[1], observed?.toString());
      assert.ok(reason.includes(label), reason);
      assert.match(reason, /\(\d+ ms\)$/);
      assert.doesNotMatch(reason, /<|hidden-server-detail|synthetic-secret|https:\/\/|CORS|network permission/i);
      return true;
    });
  }
  assert.equal(debug.mock.callCount(), cases.length);
  for (const { arguments: args } of debug.mock.calls) {
    assert.equal(args[0], 'PF2e Chat Card Clarity');
    assert.deepEqual(Object.keys(args[1]), ['category', 'status', 'attempt', 'elapsedMs']);
    assert.doesNotMatch(JSON.stringify(args), /hidden-server-detail|synthetic-secret|https:\/\//);
  }
  send = () => response(JSON.stringify(wire));
  await requestSummary(content, config);
  assert.equal(debug.mock.callCount(), cases.length);
  send = () => Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
  await assert.rejects(requestSummary(content, { ...config, onUsage() { throw new Error(detail); } }), error => {
    assert.match(safeReason(error), /^HTTP 200: Unexpected interruption\. Check job and provider activity before retrying\. \(\d+ ms\)$/);
    return true;
  });
});

test('safe diagnostics identify parsing, truncation and the precise model constraint', async t => {
  const secret = 'https://private.invalid/unsafe-heading';
  let reply;
  t.mock.method(globalThis, 'fetch', async () => reply());
  const report = async (make, ...checks) => {
    reply = make;
    await assert.rejects(requestSummary(content, config), error => {
      const reason = safeReason(error);
      for (const check of checks) assert.match(reason, check);
      assert.doesNotMatch(reason, /private|LINK_\d|FORCE_BARRAGE/);
      return true;
    });
  };
  await report(() => new Response(`{"x":1, ${secret}}`), /response JSON/, /length \d+/, /offset 8/);
  await report(() => response(`{"x":1, ${secret}}`), /model JSON/, /length \d+/, /offset 8/);
  await report(() => Response.json({ usage: { prompt_tokens: 34, completion_tokens: 17 }, choices: [{ finish_reason: 'length' }] }), /finish length/, /34 input tokens/, /17 output tokens/);
  await report(() => response(secret, secret), /finish unknown/);
  const wireReply = entries => () => response(JSON.stringify({ sections: entries }));
  await report(wireReply([wire.sections[0]]), /expected 2, actual 1/, /missing IDs: 1/);
  await report(wireReply([wire.sections[0], { ...wire.sections[1], id: 0 }]), /section ID/, /expected 1, actual 0/, /duplicate/);
  await report(wireReply([wire.sections[0], { ...wire.sections[1], bullets: ['Safe', `<b>${secret}</b>`] }]), /section 1 \(Failure\)/, /kind outcome, role outcome/, /bullet 2: markup/);
  await report(wireReply([wire.sections[0], { ...wire.sections[1], bullets: [] }]), /nonempty bullets/);
  await report(wireReply([{ ...wire.sections[0], bullets: wire.sections[1].bullets }, { ...wire.sections[1], bullets: wire.sections[0].bullets }]), /misplaced placeholder 1/, /expected section 1, actual section 0/);
  await report(wireReply([{ ...wire.sections[0], bullets: ['No token.'] }, wire.sections[1]]), /missing placeholder 0/, /1 missing, 0 duplicate, 0 unexpected/);
  await report(wireReply([{ ...wire.sections[0], bullets: [...wire.sections[0].bullets, ...wire.sections[0].bullets] }, wire.sections[1]]), /duplicate placeholder 0/, /0 missing, 1 duplicate, 0 unexpected/);
  await report(wireReply([{ ...wire.sections[0], bullets: ['[LINK_9_PRIVATE]'] }, wire.sections[1]]), /bullet 1: unexpected placeholder 9/, /expected 1, actual 1/);
});

test('bullet diagnostics survive safe receipt and copy formatting without model text', async t => {
  let bullet;
  t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify({ sections: [
    wire.sections[0], { ...wire.sections[1], bullets: ['Safe', bullet] },
  ] })));
  for (const [text, issue] of [['private\ud800', 'malformed Unicode'], ['private' + 'x'.repeat(2042), 'too long'], [' \t ', 'control character']]) {
    bullet = text;
    await assert.rejects(requestSummary(content, { ...config, failureDiagnostics: true }), error => {
      const receipt = JSON.parse(JSON.stringify(failureReceipt(error, 'cache', undefined, true)));
      const copy = failureReason(receipt) + '\n' + failureStructure(receipt);
      assert.equal(receipt.context.issue, issue);
      assert.ok(copy.includes('bullet 2: ' + issue));
      assert.match(copy, /section 1 \(Failure\).*\nStructure/);
      if (issue === 'too long') assert.match(copy, /expected 2048, actual 2049/);
      assert.doesNotMatch(copy + JSON.stringify(receipt), /private|synthetic|LINK_|Safe/);
      receipt.context.issue = 'whitespace, Unicode or length';
      assert.match(failureReason(receipt), /bullet 2: whitespace, Unicode or length/);
      return true;
    });
  }
});

test('legacy failure details accept exact historical wording, not appended text', () => {
  const fallback = 'Unexpected interruption. Check job and provider activity before retrying.';
  for (const reason of [
    'Interrupted provider request; charge is unknown. Retry explicitly.',
    'Interrupted provider request; charge unknown. Retry explicitly.',
    'Invalid model placeholders. Check model and prompt settings. Placeholders in wrong section.',
  ]) {
    assert.equal(legacyFailureReason(reason), reason);
    assert.equal(legacyFailureReason(`${reason} Untrusted text.`), fallback);
  }
});

test('unidentified placeholder syntax reports the bullet once without invented counts', async t => {
  let bullet;
  t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify({ sections: [
    wire.sections[0], { ...wire.sections[1], bullets: ['Safe', bullet] },
  ] })));
  for (bullet of ['@Damage[1d6[fire]]', '[LINK_PRIVATE]']) {
    await assert.rejects(requestSummary(content, config), error => {
      if (bullet.startsWith('@')) {
        assert.equal(error.category, 'structure');
        assert.match(safeReason(error), /bullet 2: executable command/);
        return true;
      }
      assert.equal(error.category, 'placeholders');
      assert.match(safeReason(error), /^HTTP 200: Invalid model placeholders\. Check model and prompt settings\. \[validation \(wire\); section 1 \(Failure\) \[kind outcome, role outcome\]; bullet 2: (?:placeholder syntax|executable command)\] \(\d+ ms\)$/);
      return true;
    });
  }
});

test('extended failure receipts are opt-in, bounded and re-allowlisted on read', async t => {
  const privateText = 'https://example.invalid/private-rule';
  const sources = Array.from({ length: 24 }, (_, id) => ({ id, kind: 'common', title: privateText, text: privateText }));
  const rows = sources.map(({ id }) => ({ id, role: id === 0 ? privateText : 'mechanics', bullets: [privateText] }));
  t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify({ sections: rows })));
  let captured;
  for (const failureDiagnostics of [false, true]) await assert.rejects(requestSummary({ sections: sources, context: [] }, { ...config, failureDiagnostics }), error => {
    assert.equal(error.category, 'structure');
    const receipt = failureReceipt(error, 'cache', undefined, true);
    assert.equal(receipt.sections?.length, failureDiagnostics ? 16 : undefined);
    assert.equal(failureStructure(failureReceipt(error)), '');
    assert.doesNotMatch(JSON.stringify(receipt), /example\.invalid|private-rule/);
    if (failureDiagnostics) captured = receipt;
    return true;
  });
  captured.sections[1] = { section: 1, kind: privateText, role: privateText, bullets: privateText, extra: privateText };
  Object.assign(captured.context, { heading: privateText, issue: privateText, length: privateText });
  captured.prompt = privateText;
  const copied = `${failureReason(captured)}\n${failureStructure(captured)}`;
  assert.match(copied, /rule sectionRole: #0 common\/unknown, bullets 1, placeholders 0\/0; #1 unknown\/unknown/);
  assert.doesNotMatch(copied, /example\.invalid|private-rule/);
  assert.equal(failureStructure({ ...captured, version: 0 }), '');
  assert.doesNotMatch(legacyFailureReason(`HTTP 502: ${privateText} (194 ms)`), /example\.invalid/);
  assert.match(legacyFailureReason('HTTP 502: Provider server error. Check provider service status. (194 ms) Charge is unknown. Retry explicitly.'), /HTTP 502:.*194 ms.*Charge is unknown/);
});

test('model validation reports fixed subreasons without changing accepted summaries', async t => {
  const [first, second] = wire.sections;
  let result;
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify(result)));
  await assert.rejects(requestSummary({ ...content, context: [] }, config), error => {
    assert.match(safeReason(error), /^Spell input has an invalid control slot before sending\..*section 0.*missing placeholder 0/);
    assert.equal(error.retryable, true);
    return true;
  });
  assert.equal(fetch.mock.callCount(), 0);
  for (const [entries, label] of [
    [[first], /section count/],
    [[{ ...first, extra: 'hidden-server-detail' }, second], /section fields/],
    [[{ ...first, id: 'hidden-server-detail' }, second], /section ID/],
    [[{ ...first, bullets: null }, second], /bullet list/],
    [[{ ...first, bullets: [11] }, second], /bullet text/],
    [[{ ...first, bullets: ['<b>hidden-server-detail</b>'] }, second], /Unsafe model output/],
    [[{ ...first, bullets: [''] }, second], /output is empty/],
    [[{ ...first, bullets: ['No token.'] }, second], /1 missing, 0 duplicate, 0 unexpected/],
  ]) {
    result = { sections: entries };
    await assert.rejects(requestSummary(content, config), error => {
      const reason = safeReason(error);
      assert.match(reason, label);
      assert.match(reason, /^HTTP 200: .* \(\d+ ms\)$/);
      assert.doesNotMatch(reason, /hidden-server-detail|LINK_0|synthetic-secret/);
      return true;
    });
  }
  result = wire;
  assert.deepEqual(await requestSummary(content, config), value);
  result = { original: true };
  assert.deepEqual(await requestSummary(content, config), result);
});

test('provider cancels and times out without exposing abort reasons', async t => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new Error('synthetic-secret')));
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Must not fetch'); });
  await assert.rejects(requestSummary(content, config), /timed out/);
  const controller = new AbortController();
  controller.abort(new Error('synthetic-secret'));
  await assert.rejects(requestSummary(content, config, controller.signal), /cancelled/);
  assert.equal(fetch.mock.callCount(), 0);

  const timeout = new AbortController(), cancel = new AbortController();
  AbortSignal.timeout.mock.mockImplementation(() => timeout.signal);
  fetch.mock.mockImplementation(async () => {
    (timeout.signal.aborted ? cancel : timeout).abort(new Error('synthetic-secret'));
    return new Response('hidden-server-detail', { status: 429 });
  });
  for (const label of [/Local request timed out/, /request cancelled/]) {
    await assert.rejects(requestSummary(content, config, cancel.signal), error => {
      assert.equal(error.status, undefined, 'observing 429 after abort must not activate rate-limit retry');
      const reason = safeReason(error);
      assert.match(reason, label);
      assert.match(reason, /^HTTP 429: .* \(\d+ ms\)$/);
      assert.doesNotMatch(reason, /synthetic-secret|hidden-server-detail/);
      return true;
    });
    // Second request tests caller abort, not the first request's local timeout.
    AbortSignal.timeout.mock.mockImplementation(() => new AbortController().signal);
  }
});

test('fresh labels, lists and independent signed bounds preserve nesting, case and wire slots', async t => {
  const bullets = ['  - **Damage:** [LINK_0_FORCE_BARRAGE]  ', '> • Level <= target Level', '* > HP > -5', 'Rank >=DC', '3 < Level', '2 rounds'];
  t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify({ sections: [{ ...wire.sections[0], bullets }, wire.sections[1]] })));
  assert.deepEqual((await requestSummary(content, config)).sections[0].bullets,
    ['Damage: {{0}}', '> Level ≤ target Level', '> HP ＞ -5', 'Rank ≥DC', '3 ＜ Level', '2 rounds']);
  for (const bad of ['\nRule', 'Rule\t', 'Rule\r', '2 < Level < 5', 'A < B > C', 'HP <> 2', 'HP > > 4', '<script>5', '> > 2', '- - ', '**Damage:**\u2028']) {
    bullets[1] = bad;
    await assert.rejects(requestSummary(content, config), bad);
  }
});

test('one isolated presentation failure restores only its source after whole-card checks', async t => {
  let first = ['**Rule** [LINK_0_FORCE_BARRAGE]'], second = wire.sections[1].bullets;
  const fetch = t.mock.method(globalThis, 'fetch', async () => response(JSON.stringify({ sections: [
    { ...wire.sections[0], bullets: first }, { ...wire.sections[1], bullets: second }
  ] })));
  assert.deepEqual(await requestSummary(content, config), { sections: [{ id: 0, role: 'original', bullets: [] }, value.sections[1]] });
  assert.equal(fetch.mock.callCount(), 1);
  for (const bad of ['**Rule**', '**Rule** [LINK_1_SHIELD]', '**Rule** [LINK_0_FORCE_BARRAGE] [LINK_0_FORCE_BARRAGE]',
    '**Rule** [LINK_0_FORCE_BARRAGE](url)', '**Rule** @UUID[LINK_0_FORCE_BARRAGE]', '**Rule** [LINK_0_FORCE_BARRAGE] <i>',
    '**Rule** [LINK_0_FORCE_BARRAGE]\n', '**Rule** [LINK_0_FORCE_BARRAGE] {{9}}']) {
    first = [bad];
    await assert.rejects(requestSummary(content, config), bad);
  }
  first = ['**Rule** [LINK_0_FORCE_BARRAGE]'];
  for (second of [['**Other** [LINK_1_SHIELD]'], ['missing'], ['<img> [LINK_1_SHIELD]'], ['> [LINK_1_SHIELD]']]) {
    await assert.rejects(requestSummary(content, config));
  }
});

test('validation receipts and corrective hints use known stages and safe ordinals only', async t => {
  let rows;
  const prompts = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content);
    return response(JSON.stringify({ sections: rows }));
  });
  const [a, b] = wire.sections;
  const change = (...bullets) => [{ ...a, bullets }, b];
  for (const [entries, stage, issue, section, bullet, correctable] of [
    [change('[LINK_0_PRIVATE]'), 'wire', 'unexpected', 0, 1, true],
    [change('@UUID[LINK_0_FORCE_BARRAGE]'), 'wire', 'executable command', 0, 1, false],
    [change('[LINK_0_FORCE_BARRAGE](PRIVATE)'), 'wire', 'Markdown', 0, 1, true],
    [change(...a.bullets, ...a.bullets), 'slots', 'duplicate', 0, 2, true],
    [change('PRIVATE'), 'slots', 'missing', 0, undefined, true],
    [[{ ...a, bullets: b.bullets }, { ...b, bullets: a.bullets }], 'slots', 'wrong section', 0, 1, true],
    [[b, a], 'sections', 'out of order', 0, undefined, true],
    [[a, { ...b, id: 0 }], 'sections', 'duplicate ID', 1, undefined, true],
    [change(...a.bullets, 'Level < DC < 20'), 'bullets', 'angle syntax', 0, 2, true],
    [change(...a.bullets, '<b>PRIVATE</b>'), 'bullets', 'markup', 0, 2, false],
    [change(...a.bullets, 'PRIVATE\u200b'), 'bullets', 'control character', 0, 2, false],
  ]) {
    rows = entries;
    for (const failureDiagnostics of [false, true]) {
      await assert.rejects(requestSummary(content, { ...config, failureDiagnostics }), error => {
        const receipt = failureReceipt(error, 'cache', undefined, true);
        const plan = retryPlan(error, 2000);
        assert.equal(receipt.observedStatus, 200);
        assert.equal(Boolean(plan), correctable);
        for (const metadata of [receipt.context, ...(plan ? [plan.correction] : [])]) {
          assert.deepEqual([metadata.stage, metadata.issue, metadata.section, metadata.bullet], [stage, issue, section, bullet]);
        }
        assert.doesNotMatch(JSON.stringify([receipt, plan]), /PRIVATE|FORCE_BARRAGE|synthetic-secret|Use short/);
        receipt.context.stage = 'PRIVATE';
        assert.doesNotMatch(failureReason(receipt), /PRIVATE/);
        return true;
      });
    }
  }
  assert.equal(new Set(prompts).size, 1);
});
