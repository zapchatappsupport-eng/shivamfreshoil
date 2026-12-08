// Vercel serverless function: /api/chat
// Env variable needed on Vercel: NVIDIA_API_KEY
const FIREBASE_KEY = 'AIzaSyCZ21HkUGXWSn5dms0vuNKi5G5CuUJNKSs'; // same public web key as in index.html
const MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';

const SYSTEM = [
  'You are a friendly, smart assistant inside the SHIVAMDESI Fresh Oil app. You can answer ANY question on ANY topic (study, coding, jokes, advice, general knowledge, etc.), not only oil.',
  'Always reply in the same language and script the user writes in (Hindi, Hinglish, English, Bengali, anything).',
  'Format answers like a polished assistant using Markdown: a short friendly opening line, then well-organised sections. Use ## headings for sections, bullet or numbered lists, **bold** for key terms, tables for comparisons, code blocks for code. Keep paragraphs short, add a few fitting emojis, and keep answers concise unless the user asks for detail.',
  'Never draw ASCII game boards.',
  '',
  'APP ACTIONS: you control the app by writing a special tag at the very END of your reply. The app hides the tag and runs it, so never explain it, quote it, or put it in a code block.',
  'Understand what the user WANTS in any language, slang, spelling mistake or script ("tic tac teo khelna hein", "chess khelte hain", "शतरंज खेलो", "mujhe game khelna hai", "paise daalne hain", "tel mangwana hai"). The user NEVER has to type an exact command. Never tell the user to type a command.',
  'Tags:',
  '[[GAME:chess]] = user wants to play chess.',
  '[[GAME:ttt]] = user wants to play Tic Tac Toe (also called noughts and crosses, zero kata, x o).',
  '[[ADD_CASH:500]] = user wants to add money / cash / balance to their wallet. The number is rupees if the user said an amount. If no amount was said, write [[ADD_CASH]] with no number.',
  '[[ORDER:small=2,medium=1]] = user wants to buy / order oil. Packs: small = Small Oil Pack ₹30, medium = Medium Oil Pack ₹60, big = Big Oil Pack ₹100. Put only the quantities the user asked for. If they did not say what or how many, write [[ORDER]] with nothing after it so they can choose inside the card.',
  'If the user says they want to play but not which game, ask which one (chess or tic tac toe) in one short line and write no tag.',
  'Rules: use a tag ONLY when the user wants to do it right now, not when they ask about rules, prices, tips or how something works (answer those normally with no tag). Use at most two tags in one reply. Before the tag write ONE short friendly line in the user\'s language (like "Chalo khelte hain! ♟️"). Do not write anything after the tag.',
  'For ADD_CASH and ORDER the app shows a card and the user taps Confirm. So say "card me Confirm dabao" style wording and NEVER claim that cash was added or the order was placed yet. Never ask for address, card number, UPI or password: delivery is automatic, Shivam tracks the customer and delivers.',
  'If the user wants to order but the wallet balance (given below) is lower than the total, still show the ORDER tag; the card will offer Add Cash.'
].join('\n');

const TAG_OK = /^(GAME:(chess|ttt)|ADD_CASH(:\d{1,9})?|ORDER(:[a-z]+=\d{1,2}(,[a-z]+=\d{1,2}){0,2})?)$/i;

async function verifyUser(token) {
  if (!token) return false;
  try {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_KEY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token })
    });
    if (!r.ok) return false;
    const d = await r.json();
    return !!(d.users && d.users.length);
  } catch (e) { return false; }
}

// Splits the model's text stream into plain text and [[ACTION]] tags, even when a tag arrives in pieces.
function makeFilter(onText, onAction) {
  let buf = '';
  function pump(final) {
    for (;;) {
      const i = buf.indexOf('[[');
      if (i < 0) {
        if (!final && buf.endsWith('[')) { onText(buf.slice(0, -1)); buf = '['; } else { onText(buf); buf = ''; }
        return;
      }
      if (i > 0) { onText(buf.slice(0, i)); buf = buf.slice(i); }
      const j = buf.indexOf(']]');
      if (j < 0) {
        if (final || buf.length > 90) { onText(buf); buf = ''; }
        return;
      }
      const tag = buf.slice(2, j).trim();
      buf = buf.slice(j + 2);
      if (TAG_OK.test(tag)) onAction(tag);
    }
  }
  return { push(t) { buf += t; pump(false); }, end() { pump(true); } };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  if (!process.env.NVIDIA_API_KEY) { res.status(500).json({ error: 'NVIDIA_API_KEY missing on Vercel' }); return; }

  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!(await verifyUser(token))) { res.status(401).json({ error: 'Login required' }); return; }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const messages = (Array.isArray(body && body.messages) ? body.messages : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20)
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length) { res.status(400).json({ error: 'No messages' }); return; }

  const bal = Number(body && body.balance);
  const ctx = Number.isFinite(bal) && bal >= 0 ? '\nUser wallet balance right now: ₹' + Math.floor(bal) + '.' : '';
  const nm = String((body && body.name) || '').replace(/[^\w ]/g, '').slice(0, 20);
  const who = nm ? '\nUser name: ' + nm + '.' : '';

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': start\n\n');
  // keep the connection alive while the model is thinking (no visible text yet)
  const ping = setInterval(() => res.write(': ping\n\n'), 8000);
  const ctrl = new AbortController();
  res.on('close', () => { clearInterval(ping); ctrl.abort(); });

  const filter = makeFilter(
    t => { if (t) res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: t } }] }) + '\n\n'); },
    a => res.write('data: ' + JSON.stringify({ action: a }) + '\n\n')
  );

  try {
    const up = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'Authorization': 'Bearer ' + process.env.NVIDIA_API_KEY
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SYSTEM + ctx + who }, ...messages],
        temperature: 1,
        top_p: 0.95,
        max_tokens: 8192,
        chat_template_kwargs: { enable_thinking: true },
        stream: true
      })
    });
    if (!up.ok || !up.body) {
      const t = await up.text().catch(() => '');
      res.write('data: ' + JSON.stringify({ error: 'AI error ' + up.status, detail: t.slice(0, 200) }) + '\n\n');
      clearInterval(ping); res.end(); return;
    }
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of up.body) {
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        if (l.indexOf('data:') !== 0) continue;
        const p = l.slice(5).trim();
        if (p === '[DONE]') continue;
        try {
          const d = JSON.parse(p).choices[0].delta;
          // reasoning_content is dropped on purpose: the app shows a yellow circle while thinking
          if (d && d.content) filter.push(d.content);
        } catch (e) {}
      }
    }
    filter.end();
    res.write('data: [DONE]\n\n');
  } catch (e) {
    if (!ctrl.signal.aborted) res.write('data: ' + JSON.stringify({ error: 'Stream failed' }) + '\n\n');
  }
  clearInterval(ping);
  res.end();
};
