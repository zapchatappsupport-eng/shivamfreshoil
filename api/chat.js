// Vercel serverless function: /api/chat
// Env variable needed on Vercel: NVIDIA_API_KEY
const FIREBASE_KEY = 'AIzaSyCZ21HkUGXWSn5dms0vuNKi5G5CuUJNKSs'; // same public web key as in index.html
const MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const SYSTEM = [
  'You are a friendly, smart assistant inside the SHIVAMDESI Fresh Oil app.',
  'Reply in the language the user writes in (Hinglish is fine).',
  'Format answers like a polished assistant using Markdown: a short friendly opening line, then well-organised sections.',
  'Use ## headings for sections, bullet or numbered lists for steps and options, **bold** for key terms, tables for comparisons, and code blocks for code.',
  'Keep paragraphs short, add a few fitting emojis, and keep answers concise unless the user asks for detail.',
  'Never draw ASCII game boards.',
  'The app itself runs Tic Tac Toe and Chess inside the chat: if the user wants to play a game, tell them to type "tic tac toe khelo" or "chess khelo".'
].join(' ');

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
        messages: [{ role: 'system', content: SYSTEM }, ...messages],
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
          if (d && d.content) res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: d.content } }] }) + '\n\n');
        } catch (e) {}
      }
    }
    res.write('data: [DONE]\n\n');
  } catch (e) {
    if (!ctrl.signal.aborted) res.write('data: ' + JSON.stringify({ error: 'Stream failed' }) + '\n\n');
  }
  clearInterval(ping);
  res.end();
};
