// popup.js - real Gemini + NewsAPI agent flow
const geminiInput = document.getElementById('geminiKey');
const newsKeyInput = document.getElementById('newsApiKey');
const saveKeyButton = document.getElementById('saveApiKey');
const runButton = document.getElementById('runAgent');
const promptInput = document.getElementById('prompt');
const logsOutput = document.getElementById('logs');
const responseBox = document.getElementById('responseBox');
const keyStatus = document.getElementById('keyStatus');

// helper: remove markdown/code fences like ```json ... ``` or ``` ... ```
function stripFences(text) {
  if (!text || typeof text !== 'string') return text;
  // remove a leading ```json or ``` plus optional whitespace/newline
  text = text.replace(/^\s*```(?:json)?\s*/i, '');
  // remove a trailing ```
  text = text.replace(/\s*```\s*$/i, '');
  return text.trim();
}


function log(msg) {
  console.log(msg);
  logsOutput.textContent += msg + '\n\n';
  logsOutput.scrollTop = logsOutput.scrollHeight;
}

function saveKeysToStorage(gemini, news) {
  return new Promise(resolve => {
    chrome.storage.local.set({ geminiKey: gemini, newsKey: news }, () => resolve(chrome.runtime.lastError));
  });
}

function getKeysFromStorage() {
  return new Promise(resolve => {
    chrome.storage.local.get(['geminiKey','newsKey'], (data) => resolve(data));
  });
}

async function saveKeys() {
  const g = geminiInput.value.trim();
  const n = newsKeyInput.value.trim();
  if (!g || !n) {
    keyStatus.textContent = 'Both keys required.';
    keyStatus.style.color = 'red';
    return;
  }
  await saveKeysToStorage(g,n);
  keyStatus.textContent = 'Keys saved.';
  keyStatus.style.color = 'green';
  geminiInput.type = newsKeyInput.type = 'password';
}

async function loadKeys() {
  const data = await getKeysFromStorage();
  if (data && data.geminiKey) geminiInput.value = data.geminiKey;
  if (data && data.newsKey) newsKeyInput.value = data.newsKey;
  if (data && (data.geminiKey || data.newsKey)) {
    keyStatus.textContent = 'Keys loaded from storage';
    keyStatus.style.color = 'green';
    geminiInput.type = newsKeyInput.type = 'password';
  } else {
    keyStatus.textContent = 'Paste and save your Gemini + NewsAPI keys';
    keyStatus.style.color = '#555';
  }
}

loadKeys();
document.addEventListener('DOMContentLoaded', loadKeys);
saveKeyButton.addEventListener('click', saveKeys);

// ---------- Helper: parse month-year like "september 2024" ----------
function parseDateRangeFromPrompt(prompt) {
  const months = {
    january:1, february:2, march:3, april:4, may:5, june:6,
    july:7, august:8, september:9, october:10, november:11, december:12
  };
  const re = new RegExp(`\\b(${Object.keys(months).join('|')})\\s+(\\d{4})\\b`, 'i');
  const m = prompt.match(re);
  if (m) {
    const month = months[m[1].toLowerCase()];
    const year = parseInt(m[2],10);
    const from = new Date(Date.UTC(year, month-1, 1)).toISOString().slice(0,10);
    // last day of month:
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const to = new Date(Date.UTC(year, month-1, last)).toISOString().slice(0,10);
    return { from, to };
  }
  // fallback: last 7 days
  const today = new Date();
  const to = today.toISOString().slice(0,10);
  const past = new Date(today.getTime() - 7*24*60*60*1000);
  const from = past.toISOString().slice(0,10);
  return { from, to };
}

// ---------- Tool: News search via NewsAPI ----------
async function searchNewsWithNewsAPI(newsKey, q, from, to, pageSize=5) {
  log(`[TOOL] searchNews: q="${q}", from=${from}, to=${to}`);
  const params = new URLSearchParams({
    q,
    from,
    to,
    language: 'en',
    pageSize: String(pageSize),
    sortBy: 'relevancy',
    apiKey: newsKey
  });
  const url = `https://newsapi.org/v2/everything?${params.toString()}`;
  const r = await fetch(url);
  if (!r.ok) {
    const txt = await r.text();
    throw new Error(`NewsAPI error: ${r.status} ${r.statusText} - ${txt}`);
  }
  const data = await r.json();
  // normalize minimal fields
  const articles = (data.articles || []).map(a => ({
    title: a.title,
    description: a.description,
    source: a.source?.name,
    publishedAt: a.publishedAt,
    url: a.url
  }));
  log(`[TOOL RESULT] searchNews -> ${articles.length} articles`);
  return articles;
}

// ---------- Tool: call Gemini generateContent (REST) ----------
async function callGemini(geminiKey, promptText, model = 'gemini-2.5-flash') {
  log(`[LLM CALL] Gemini generateContent (model=${model})`);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = {
    contents: [
      { parts: [ { text: promptText } ] }
    ],
    // you can set generationConfig here if needed
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': geminiKey
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const errTxt = await res.text();
    throw new Error(`Gemini error: ${res.status} ${res.statusText} - ${errTxt}`);
  }
  const data = await res.json();
  // per docs the text is in candidates[0].content.parts[0].text
  const candidate = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!candidate) {
    // fallback: try other shapes
    const flat = JSON.stringify(data).slice(0,1000);
    throw new Error('Gemini returned unexpected shape: ' + flat);
  }
  log(`[LLM RESULT] ${candidate.slice(0,400)}${candidate.length>400? '...':''}`);
  return candidate;
}

// ---------- AGENT SEQUENCE ----------
async function runAgent() {
  runButton.disabled = true;
  runButton.textContent = 'Agent working...';
  logsOutput.textContent = '';
  responseBox.value = '';

  try {
    const { geminiKey, newsKey } = await getKeysFromStorage();
    const gemKey = geminiInput.value.trim() || geminiKey;
    const nKey = newsKeyInput.value.trim() || newsKey;
    const prompt = promptInput.value.trim();
    if (!gemKey || !nKey || !prompt) {
      const msg = 'ERROR: Gemini key, NewsAPI key and prompt are required.';
      log(msg);
      responseBox.value = msg;
      return;
    }

    // Conversation history (for your assignment logs) — we store steps
    const history = [];
    history.push({ role: 'user', prompt });

    // Step 1: ask Gemini which tool to call (force JSON output)
    const dateRange = parseDateRangeFromPrompt(prompt);
    const toolDecisionPrompt = `
You are an agent that must choose a single tool to call for this user request.
Available tool: searchNews with parameters {q, from, to, pageSize}.
User request: "${prompt}"
Choose the appropriate parameters and respond ONLY with a JSON object like:
{"tool_to_call":"searchNews", "parameters": {"q":"...", "from":"YYYY-MM-DD", "to":"YYYY-MM-DD", "pageSize":5}}
Use the provided date range: from=${dateRange.from}, to=${dateRange.to}.
Do not add any extra text.
`;

    log('--- QUERY 1 → LLM (tool decision) ---');
    const decisionText = await callGemini(gemKey, toolDecisionPrompt);
    log('--- LLM decision (raw) ---\n' + decisionText);
    history.push({ role:'assistant', content: decisionText });
    let parsedDecision;
    try {
      const cleaned = stripFences(decisionText);
      parsedDecision = JSON.parse(cleaned);
    } catch (e) {
      throw new Error('LLM did not return valid JSON tool decision. Raw:\n' + decisionText);
    }
    

    if (parsedDecision.tool_to_call !== 'searchNews') {
      throw new Error('LLM chose unsupported tool: ' + parsedDecision.tool_to_call);
    }

    // Step 2: call the tool (NewsAPI)
    const params = parsedDecision.parameters || {};
    const q = params.q || prompt;
    const from = params.from || dateRange.from;
    const to = params.to || dateRange.to;
    const pageSize = params.pageSize || 5;

    log(`--- TOOL CALL: searchNews (q="${q}", from=${from}, to=${to}, pageSize=${pageSize}) ---`);
    const articles = await searchNewsWithNewsAPI(nKey, q, from, to, pageSize);
    history.push({ role:'tool', toolName:'searchNews', toolResult: articles });

    // Step 3: ask Gemini to summarize the search results
    // Build a compact list to send to LLM (title | source | publishedAt | description | url)
    const compact = articles.map((a,i) => `${i+1}. ${a.title || 'No title'} — ${a.source || 'unknown'} — ${a.publishedAt || 'unknown'}\n${a.description || ''}\nURL: ${a.url}`).join('\n\n');

    const summaryPrompt = `
You are a summarizer. User asked: "${prompt}".
Here are ${articles.length} search results (title, source, date, description, url). Produce:
1) A concise 4-6 sentence summary of the overall topic / top developments.
2) A short bullet list of the top 5 articles: title — source — date (and url).
Return only the summary + bullets (no step logs).
Search results:
${compact}
`;
    log('--- QUERY 2 → LLM (summarize search results) ---');
    const finalSummary = await callGemini(gemKey, summaryPrompt);
    log('--- LLM final summary (raw) ---\n' + finalSummary);
    history.push({ role:'assistant', content: finalSummary });

    const finalClean = stripFences(finalSummary);
    responseBox.value = finalClean;
    log('--- LLM final summary (cleaned) ---\n' + finalClean);
    

  } catch (err) {
    log('ERROR: ' + (err.message || err));
    responseBox.value = 'ERROR: ' + (err.message || err);
  } finally {
    runButton.disabled = false;
    runButton.textContent = 'Run Agent';
  }
}

runButton.addEventListener('click', runAgent);
