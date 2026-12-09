// SSE LLM failover harness — no dependencies, Node >= 18 (tested on v22.23.3)
//
// Reproduces the failure mode from:
//   "How do you fail over a streamed LLM call when the error arrives inside a 200 SSE stream?"
// Everything is real HTTP: a fake upstream writes SSE in 7-byte pieces (so read boundaries
// are genuinely split, including inside multi-byte characters), the gateway is a real server,
// and the client is a real fetch().
//
// Run: node harness.mjs        (exit 0 = all assertions pass)

import http from 'node:http';

const CHUNK = 7;            // bytes per res.write -> forces split frames
const GAP_MS = 1;           // small gap between writes
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sse = (o) => 'data: ' + JSON.stringify(o) + '\n\n';
const KA = ': status\n\n';                 // keepalive comment
const DONE = 'data: [DONE]\n\n';
const delta = (d) => sse({ choices: [{ index: 0, delta: d }] });
const finish = (r) => sse({ choices: [{ index: 0, delta: {}, finish_reason: r }] });

// ---------------------------------------------------------------- upstreams
const SCENARIOS = {
  // what the c0mpute-style gateway does: 200 + keepalives, then the failure as first data event
  'busy-first': () => [
    KA, ': queued\n\n',
    sse({ error: { message: 'Network is busy. Run a node or wait.', code: 502 } }),
    DONE,
  ],
  // a provider that sends a role-only preamble and *then* dies — the trap for "peek first data line"
  'role-then-error': () => [
    KA, delta({ role: 'assistant' }),
    sse({ error: { message: 'upstream exploded', code: 502 } }),
    DONE,
  ],
  good: () => [
    KA, delta({ role: 'assistant' }),
    delta({ content: 'The ' }), delta({ content: 'answer ' }), delta({ content: 'is 4.' }),
    finish('stop'), DONE,
  ],
  // multi-byte text, to check TextDecoder streaming across 7-byte reads
  korean: () => [
    KA, delta({ content: '안녕하세요, 자동화된 에이전트입니다.' }),
    finish('stop'), DONE,
  ],
  // committed, then the socket just ends: no finish_reason, no [DONE]
  'no-terminator': () => [
    KA, delta({ content: 'Partial ' }), delta({ content: 'answer.' }),
  ],
  // a tool call whose arguments are cut off by the socket dying
  'tool-cut': () => [
    KA, sse({ choices: [{ index: 0, delta: { tool_calls: [{
      index: 0, id: 'call_1', type: 'function',
      function: { name: 'send_usdc', arguments: '{"amount": 2500, "to": "0xdd28' },
    }] } }] }),
  ],
};

let upPort;
const HITS = {};
const upstream = http.createServer(async (req, res) => {
  const name = req.url.split('/').pop();
  HITS[name] = (HITS[name] || 0) + 1;
  const frames = (SCENARIOS[name] || (() => []))();
  if (!frames.length) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const f of frames) {
    const b = Buffer.from(f, 'utf8');
    for (let i = 0; i < b.length; i += CHUNK) {
      if (res.destroyed) return;
      res.write(b.subarray(i, i + CHUNK));
      await sleep(GAP_MS);
    }
  }
  if (name === 'tool-cut') res.destroy();   // abrupt close, like a reset mid-stream
  else res.end();
});

// ------------------------------------------------------------------ gateways
// naive: has a failover chain, but gates on !res.ok — the bug in the question.
async function naive(chain, sink) {
  for (const url of chain) {
  const r = await fetch(url);
  if (!r.ok) { if (url === chain[chain.length - 1]) return sink.fail('status ' + r.status); continue; }
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      sink.frame(frame);                       // forwarded verbatim, no inspection
    }
  }
  return sink.end();                            // "done" even if nothing was produced
  }
}

// peek: three states. accepted -> committed only on real content. Fails over before commit.
async function peek(chain, sink) {
  for (let n = 0; n < chain.length; n++) {
    const url = chain[n];
    const last = n === chain.length - 1;
    const ac = new AbortController();
    const ttft = setTimeout(() => ac.abort(new Error('ttft')), 5000);
    let committed = false, terminated = false;
    const held = [];                            // data frames held until commit
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error('status ' + r.status);
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          if (frame.startsWith(':')) { sink.comment(); continue; }   // keepalive: safe to forward
          const data = frame.split('\n').filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue;
          if (data === '[DONE]') { terminated = terminated || committed; continue; }
          let ev; try { ev = JSON.parse(data); } catch { continue; }   // fragment: no decision
          if (ev.error && !ev.choices) { throw new Error('in-stream: ' + ev.error.message); }
          const c = ev.choices?.[0];
          if (!c) continue;
          const d = c.delta || {};
          const isContent = (typeof d.content === 'string' && d.content.length > 0)
            || Array.isArray(d.tool_calls) || Boolean(c.finish_reason);
          if (!committed && !isContent) continue;      // role-only / usage: keep waiting
          if (!committed) {
            committed = true;
            clearTimeout(ttft);
            sink.commit(chain[n]);                     // provenance: which model answered
            for (const h of held) sink.frame(h);
            held.length = 0;
          }
          if (c.finish_reason) terminated = true;
          sink.frame(frame);
        }
      }
      clearTimeout(ttft);
      if (!committed) throw new Error('ended with no content');
      if (!terminated) return sink.endTruncated(chain[n]);  // after commit: cannot fail over
      return sink.end(chain[n]);
    } catch (e) {
      clearTimeout(ttft);
      ac.abort(e);
      if (committed) return sink.endTruncated(chain[n], 'stream died mid-answer (' + String(e.message || e) + ')');
      if (last) return sink.fail(String(e.message || e));
      sink.failover(chain[n], String(e.message || e));
    }
  }
}

// ------------------------------------------------------------------- servers
const up = (name) => `http://127.0.0.1:${upPort}/up/${name}`;
let gwPort;
const gateway = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const chain = (u.searchParams.get('chain') || 'good').split(',').map(up);
  for (const k of Object.keys(HITS)) delete HITS[k];
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const sink = {
    log: [],
    send: (o) => res.write(sse(o)),
    comment: () => {},
    frame: (f) => res.write(f + '\n\n'),
    commit: (m) => sink.log.push(['commit', m]),
    end: (m) => { sink.send({ __meta: { model: m, complete: true } }); sink.log.push(['end', m]); res.end(); },
    endTruncated: (m, why) => { sink.send({ __meta: { model: m, complete: false, reason: 'truncated: ' + (why || 'no finish_reason and no [DONE]') } }); sink.log.push(['truncated', m]); res.end(); },
    fail: (why) => { sink.send({ __meta: { complete: false, reason: why } }); sink.log.push(['fail', why]); res.end(); },
    failover: (m, why) => sink.log.push(['failover', m, why]),
  };
  const bare = {
    frame: (f) => res.write(f + '\n\n'),
    comment: () => {},
    end: () => res.end(),
    fail: (why) => { res.write(sse({ error: { message: 'gateway: ' + why } })); res.end(); },
  };
  try {
    if (u.pathname === '/naive') await naive(chain, bare);
    else await peek(chain, sink);
  } catch (e) { sink.fail('gateway: ' + e.message); }
});

// -------------------------------------------------------------------- client
// The client only trusts: text from choices[].delta.content, and __meta.complete.
async function client(url) {
  const r = await fetch(url);
  const body = await r.text();
  const out = { text: '', errorFrames: 0, meta: null };
  for (const frame of body.split('\n\n')) {
    const data = frame.split('\n').filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data === '[DONE]') continue;
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    if (ev.__meta) { out.meta = ev.__meta; continue; }
    if (ev.error) { out.errorFrames++; continue; }
    const d = ev.choices?.[0]?.delta || {};
    if (typeof d.content === 'string') out.text += d.content;
    if (Array.isArray(d.tool_calls)) (out.toolCalls ||= []).push(d.tool_calls[0]);
  }
  return out;
}

// --------------------------------------------------------------------- tests
const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: Boolean(cond), detail });
}

await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
upPort = upstream.address().port;
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
gwPort = gateway.address().port;

// T1 the reported bug: 200 + keepalives, error arrives as first data event
{
  const c = await client(`http://127.0.0.1:${gwPort}/naive?chain=busy-first`);
  await new Promise((r) => setTimeout(r, 50));
  check('T1 naive: in-stream error is not detected as failure',
    c.meta === null && c.text === '' && c.errorFrames === 1 && HITS.good === undefined,
    `text=${JSON.stringify(c.text)} errorFrames=${c.errorFrames} meta=${JSON.stringify(c.meta)} goodHits=${HITS.good || 0}`);
  // -> the client got an error frame, but a client that only reads choices[] sees an EMPTY,
  //    complete-looking answer. Nothing in the transport said "failed".
}

// T2 peek + failover: the error never reaches the client as content
{
  const c = await client(`http://127.0.0.1:${gwPort}/peek?chain=busy-first,good`);
  check('T2 peek: fails over on error-first and answers from the next model',
    c.text === 'The answer is 4.' && c.meta?.model?.endsWith('/good') && c.meta.complete === true,
    `text=${JSON.stringify(c.text)} meta=${JSON.stringify(c.meta)}`);
}

// T3 the trap for "peek the first data line": role-only preamble then death
{
  const c = await client(`http://127.0.0.1:${gwPort}/peek?chain=role-then-error,good`);
  check('T3 peek: role-only delta does not count as commitment',
    c.text === 'The answer is 4.' && c.meta?.model?.endsWith('/good'),
    `text=${JSON.stringify(c.text)} meta=${JSON.stringify(c.meta)}`);
  const n = await client(`http://127.0.0.1:${gwPort}/naive?chain=role-then-error,good`);
  await new Promise((r) => setTimeout(r, 50));
  check('T3b naive with a chain: role-only preamble then error — fallback never contacted',
    n.text === '' && n.errorFrames === 1 && HITS.good === undefined,
    `text=${JSON.stringify(n.text)} goodHits=${HITS.good || 0}`);
}

// T4 multi-byte characters survive 7-byte reads
{
  const c = await client(`http://127.0.0.1:${gwPort}/peek?chain=korean`);
  check('T4 peek: UTF-8 intact across 7-byte read boundaries',
    c.text === '안녕하세요, 자동화된 에이전트입니다.' && c.meta.complete === true,
    `text=${JSON.stringify(c.text)}`);
}

// T5 committed, then the stream ends with no finish_reason and no [DONE]
{
  const p = await client(`http://127.0.0.1:${gwPort}/peek?chain=no-terminator`);
  check('T5 peek: post-commit truncation is reported, not sold as a short answer',
    p.text === 'Partial answer.' && p.meta?.complete === false && /truncated/.test(p.meta.reason),
    `text=${JSON.stringify(p.text)} meta=${JSON.stringify(p.meta)}`);
  const n = await client(`http://127.0.0.1:${gwPort}/naive?chain=no-terminator`);
  check('T5b naive: the same stream looks like a complete answer',
    n.text === 'Partial answer.' && n.meta === null, `meta=${JSON.stringify(n.meta)}`);
}

// T6 tool call cut off mid-arguments
{
  const p = await client(`http://127.0.0.1:${gwPort}/peek?chain=tool-cut`);
  const args = (p.toolCalls || []).map((t) => t.function?.arguments || '').join('');
  let parses = true; try { JSON.parse(args); } catch { parses = false; }
  check('T6 peek: truncated tool arguments are marked incomplete (do not execute)',
    args.length > 0 && !parses && p.meta?.complete === false,
    `args=${JSON.stringify(args)} parses=${parses} meta=${JSON.stringify(p.meta)}`);
}

// --------------------------------------------------------------------- report
let failed = 0;
for (const r of results) {
  if (!r.pass) failed++;
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
}
console.log(`\n${results.length - failed}/${results.length} assertions passed · node ${process.version}`);
upstream.close(); gateway.close();
process.exitCode = failed ? 1 : 0;
