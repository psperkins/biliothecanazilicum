// AnythingLLM custom agent skill: the drafts -> pending -> canon writing archive.
// Files live in <CANON_SYNC_DIR>/source/; every action is appended to source/ledger/ingest.log,
// the same ledger canon_sync.py writes to. Promoting into canon runs canon_sync.py.

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");

const STAGES = ["drafts", "pending", "canon"];
const NEXT = { drafts: "pending", pending: "canon" };
const TEXT = /\.(txt|md)$/i;
// Files moved during each agent run: a file moves at most one stage per user message,
// even if the model calls promote or publish again on its own.
const promotedThisRun = new Map();
// Prompts whose replies are status messages, not writing (presets as stored, or unexpanded slash commands).
const SKIP_PROMPT = new RegExp(
  "^(@agent\\s*)?((use|call) the canon archive (skill|tool) with action (draft|revise|edit|promote|publish|retract|list)\\b" +
  "|\\/(draft|revise|edit|promote|publish|retract|audit)\\b)", "i");
const preview = (body) => {
  const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => !l.startsWith("#")) || lines[0] || "";
  return line.length > 90 ? line.slice(0, 90) + "…" : line;
};

function slug(title) {
  return String(title).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "untitled";
}

function stamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

// Long files are read one section at a time: a whole 7,000-word essay plus a marked-up reply
// overflows a local model's 32K context, and the model then invents what it cannot see.
const WHOLE_FILE_WORDS = 4500;
const words = (s) => (String(s).match(/\S+/g) || []).length;

function romanToInt(s) {
  const v = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  const t = String(s).toLowerCase();
  if (!/^[ivxlc]+$/.test(t)) return null;
  let n = 0;
  for (let i = 0; i < t.length; i++) n += v[t[i]] < (v[t[i + 1]] || 0) ? -v[t[i]] : v[t[i]];
  return n;
}

// Split Markdown into sections at its main heading level: the shallowest level used at least twice
// (an essay's "### I. …" headings, not a lone "## subtitle"). Returns the text before the first
// section and the sections, each with its heading line and body.
function splitSections(text) {
  const lines = String(text).split("\n");
  const levels = {};
  lines.forEach((l) => { const m = l.match(/^(#{1,6})\s+\S/); if (m) levels[m[1].length] = (levels[m[1].length] || 0) + 1; });
  const level = Object.keys(levels).map(Number).sort((a, b) => a - b).find((n) => levels[n] >= 2);
  if (!level) return { head: text, sections: [] };
  const at = new RegExp(`^#{${level}}\\s+\\S`);
  const sections = [];
  let head = [];
  let cur = null;
  for (const l of lines) {
    if (at.test(l)) {
      if (cur) sections.push(cur);
      cur = { heading: l, body: [] };
    } else if (cur) cur.body.push(l);
    else head.push(l);
  }
  if (cur) sections.push(cur);
  return {
    head: head.join("\n"), hasHead: head.length > 0,
    sections: sections.map((s) => ({ heading: s.heading, body: s.body.join("\n") })),
  };
}

// The inverse of splitSections: unchanged sections come back byte for byte.
function joinSections({ head, hasHead, sections }) {
  return [...(hasHead ? [head] : []), ...sections.flatMap((s) => [s.heading, s.body])].join("\n");
}

// Find a section by numeral ("IV"), number ("4") or words from its heading ("Bhavai").
function findSection(sections, wanted) {
  const q = String(wanted || "").trim().replace(/^(section|part|chapter)\s+/i, "").replace(/[.:]$/, "");
  if (!q) return { error: "no section given" };
  const label = (s) => s.heading.replace(/^#+\s*/, "");
  const num = /^\d+$/.test(q) ? Number(q) : romanToInt(q);
  if (num) {
    const byNumeral = sections.findIndex((s) => {
      const lead = label(s).match(/^([IVXLC]+|\d+)[.):\s]/i);
      return lead && (romanToInt(lead[1]) || Number(lead[1])) === num;
    });
    if (byNumeral >= 0) return { index: byNumeral };
    if (num >= 1 && num <= sections.length) return { index: num - 1 };
  }
  const want = slug(q).split("-").filter(Boolean);
  const hits = sections.map((s, i) => [i, `-${slug(label(s))}-`]).filter(([, h]) => want.every((w) => h.includes(`-${w}-`)));
  if (hits.length === 1) return { index: hits[0][0] };
  return { error: hits.length ? "several sections match" : "no section matches", candidates: hits.map(([i]) => i) };
}

// "section IV", "part 4", "section-xiii" in a file name or message -> "IV" / "4" / "xiii".
const SECTION_WORD = /(?:^|[\s,;:._-])(?:section|part|chapter|sect?\.?)[\s._-]*([ivxlc]+|\d+)\b/i;

// The quick form: "the-art-of-transmission.md [1]", "[IV]" or "[Bhavai]".
const SECTION_BRACKET = /\[\s*(?!section\s*\])([^\]\n]{1,40}?)\s*\]/i;
const sectionIn = (s) => { const m = String(s || "").match(SECTION_BRACKET) || String(s || "").match(SECTION_WORD); return m ? { at: m.index, section: m[1] } : null; };

// Local models often put the section into the file name ("the-art-of-transmission [1]",
// "… section 1") instead of the section field. Split it back out.
function splitFileSection(file) {
  const raw = String(file || "").trim();
  const m = sectionIn(raw);
  if (!m) return { file: raw, section: null };
  return { file: raw.slice(0, m.at).replace(/[\s,;:._-]+$/, "").trim(), section: m.section };
}

// What /read does with a section when the user asks for nothing else.
const DEFAULT_REMARKS =
  "The user asked for nothing else, so give editorial remarks: reproduce this section word for word, keeping " +
  "every paragraph whole and unchanged. After a paragraph that needs remarks, leave a blank line and add one " +
  "callout block per remark, each followed by a blank line, in exactly this form:\n\n> [!editor]\n> " +
  "\"quoted words\": the remark.\n\nNever put a remark inside a paragraph. Keep the section heading as the first " +
  "line. Do not add a greeting, introduction, summary or sign-off before or after the section, so the reply can " +
  "be saved straight back with /revise.";

// --- Editor remarks: "> [!editor|fix]" callouts placed after the paragraph they concern. ---
// Each remark has a severity (fix, consider, polish, praise); a review ends with one verdict
// (ready, nearly ready, needs work), written as a last callout at the end of the section.
const LEVELS = ["fix", "consider", "polish", "praise"];
const VERDICTS = ["ready", "nearly ready", "needs work"];
const REMARK_BLOCK = /\n\n> \[!editor(?:\|[^\]\n]*)?\][^\n]*(?:\n>[^\n]*)*/g;
const stripRemarks = (body) => body.replace(REMARK_BLOCK, "");
// Files from annotations.py also carry an id line, an Approved checkbox and the original text in a
// callout. The reviewer should see only the annotation; the file keeps all of it.
const forReview = (body) => stripRemarks(body)
  .replace(/\n*^> \[!quote\]- Original[^\n]*(?:\n>[^\n]*)*/gm, "")
  .replace(/^%% annotation [^\n]*%%\s*$/gm, "").replace(/^- \[[ xX]\] Approved[^\n]*$/gm, "");
const norm = (t) => String(t).toLowerCase().replace(/[‘’`]/g, "'").replace(/[“”]/g, '"')
  .replace(/[*_]/g, "").replace(/\s+/g, " ").trim();
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const VERDICT_LINE = /^\W*verdict\W*\s*(ready|nearly ready|needs work)\b[\s.:;,\-–—]*(.*)$/i;
const TAG = /^\[?\s*(fix|consider|polish|praise)\s*\]?\s*[:\-–—]?\s*/i;

// Remarks as the model sends them: a JSON list, callout blocks, or one per line as
// [level] "quoted words" => remark, plus "VERDICT: ready|nearly ready|needs work — sentence".
// Returns [{quote, remark, level}] with at most one {verdict: true, level, remark} item.
function parseRemarks(raw) {
  const text = String(raw || "").trim();
  if (!text) return [];
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j.map((r) => typeof r === "string" ? parseRemarks(r)[0]
      : { quote: String(r.quote || r.words || ""), remark: String(r.remark || r.note || r.text || ""), level: LEVELS.includes(String(r.level || "").toLowerCase()) ? String(r.level).toLowerCase() : "consider" })
      .filter((r) => r && r.remark);
  } catch {}
  const out = [];
  let verdict = null;
  const take = (line, levelHint) => {
    line = line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim();
    if (!line) return;
    const v = line.match(VERDICT_LINE);
    if (v) { verdict = { verdict: true, level: v[1].toLowerCase(), remark: v[2].trim() }; return; }
    let level = levelHint;
    const t = line.match(TAG);
    if (t) { level = t[1].toLowerCase(); line = line.slice(t[0].length).trim(); }
    const m = line.match(/^["“]([^"”]{2,300})["”]\s*(?:=>|->|→|:|—|–|-)?\s*(.*)$/);
    if (m) out.push({ quote: m[1], remark: m[2].trim() || line, level: level || "consider" });
    else if (out.length && !levelHint) out[out.length - 1].remark += " " + line;
    else out.push({ quote: "", remark: line, level: level || "consider" });
  };
  if (/\[!editor/.test(text)) {
    // Callout blocks (a reply saved with /revise): the header gives the severity or marks the verdict.
    for (const b of text.matchAll(/^>\s*\[!editor(?:\|([^\]\n]*))?\]([^\n]*)((?:\n>[^\n]*)*)/gm)) {
      const meta = String(b[1] || "").toLowerCase().trim();
      const body = b[3].split("\n").filter((l) => /^>/.test(l)).map((l) => l.replace(/^>\s?/, "")).join(" ").trim();
      if (meta === "verdict") {
        const v = `${b[2]} ${body}`.match(/(ready|nearly ready|needs work)/i);
        const level = v ? v[1].toLowerCase() : "nearly ready";
        verdict = { verdict: true, level, remark: body };
      } else take(body, LEVELS.includes(meta) ? meta : "consider");
    }
  } else text.split("\n").forEach((l) => take(l, null));
  return out.filter((r) => r.remark).concat(verdict ? [verdict] : []);
}

const remarkBlock = (r) => r.verdict
  ? `\n\n> [!editor|verdict] Verdict: ${r.level}\n> ${r.remark || "No further remarks."}`
  : `\n\n> [!editor|${r.level}] ${cap(r.level)}\n> ${r.text}`;

// Insert remarks into a section body (or a whole short file) after the paragraph each one quotes,
// and the verdict after the last paragraph. The body's own text is never changed, so deleting the
// callouts gives back the original exactly.
function placeRemarks(body, remarks) {
  const clean = stripRemarks(body);
  const blocks = [];
  const re = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  let m;
  while ((m = re.exec(clean))) {
    if (!/^\s*#/.test(m[0])) blocks.push({ end: m.index + m[0].length, text: norm(m[0]), notes: [] });
  }
  const notes = remarks.filter((r) => !r.verdict);
  const verdict = remarks.find((r) => r.verdict);
  if (!blocks.length) return { body: clean, placed: 0, unplaced: notes.length };
  let unplaced = 0;
  for (const r of notes) {
    const q = norm(r.quote);
    let target = q ? blocks.find((b) => b.text.includes(q)) : null;
    if (!target && q) {
      // Near miss (a word changed or dropped): the paragraph sharing most of the quote's words.
      const qw = q.split(" ").filter((w) => w.length > 2);
      let best = 0;
      for (const b of blocks) {
        const score = qw.filter((w) => b.text.includes(w)).length / (qw.length || 1);
        if (score > best) { best = score; target = b; }
      }
      if (best < 0.6) target = null;
    }
    if (!target) { unplaced++; target = blocks[blocks.length - 1]; }
    let text = r.remark.replace(/\s*\n\s*/g, " ").trim();
    if (r.quote && !norm(text).startsWith(`"${q}`)) text = `"${r.quote}": ${text}`;
    target.notes.push({ ...r, text });
  }
  if (verdict) blocks[blocks.length - 1].notes.push(verdict);
  let out = clean;
  for (const b of [...blocks].reverse()) {
    if (!b.notes.length) continue;
    out = out.slice(0, b.end) + b.notes.map(remarkBlock).join("") + out.slice(b.end);
  }
  return { body: out, placed: notes.length - unplaced, unplaced };
}

// "1 fix, 2 consider" for the confirmation.
const tally = (list) => LEVELS.map((l) => [l, list.filter((r) => !r.verdict && r.level === l).length])
  .filter(([, n]) => n).map(([l, n]) => `${n} ${l}`).join(", ");

// Ask the loaded LM Studio model for editor remarks on one section, directly, so the review does not
// depend on the agent model making a second tool call. LM Studio's address and token come from
// AnythingLLM's own settings (this skill runs inside AnythingLLM).
const REMARK_TEMPERATURE = 0.4;
async function reviewText(text, model, promptFile, styleFile) {
  const baseUrl = (process.env.LMSTUDIO_BASE_PATH || "http://localhost:1234/v1").replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json" };
  if (process.env.LMSTUDIO_AUTH_TOKEN) headers.Authorization = `Bearer ${process.env.LMSTUDIO_AUTH_TOKEN}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15 * 60 * 1000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST", headers, signal: ctl.signal,
      body: JSON.stringify({
        model, temperature: REMARK_TEMPERATURE, stream: false,
        messages: [{ role: "system", content: fs.readFileSync(promptFile, "utf8") +
          // The author's house style, kept in the vault so it can be edited in Obsidian.
          (styleFile && fs.existsSync(styleFile)
            ? "\n\nHOUSE STYLE: the author's own rules. Where the text follows them it is correct; never remark on it. " +
              "Remark where the text breaks them.\n\n" + fs.readFileSync(styleFile, "utf8")
            : "") }, { role: "user", content: text }],
      }),
    });
    if (!res.ok) throw new Error(`LM Studio answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    return String(data.choices?.[0]?.message?.content || "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "").trim();
  } finally { clearTimeout(timer); }
}

const outline = (sections) => sections.map((s, i) => `${i + 1}. ${s.heading.replace(/^#+\s*/, "")} (${words(s.body)} words)`).join("\n");

module.exports.runtime = {
  handler: async function ({ action, title, text, file, use_last_reply, section, remarks }) {
    const base = this.runtimeArgs?.CANON_SYNC_DIR || "/Users/patrickperkins/sites/drupalmtd/tools/canon-sync";
    const python = this.runtimeArgs?.PYTHON || "/opt/homebrew/bin/python3";
    const source = path.join(base, "source");
    const say = (msg) => this.introspect?.(`${this.caller}: ${msg}`);
    const runScript = (args) => new Promise((resolve) => {
      execFile(python, ["canon_sync.py", ...args], { cwd: base, timeout: 15 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => resolve({ err, log: `${stdout || ""}${stderr || ""}`.trim() }));
    });

    const ledger = (event, name, detail = "") => {
      fs.mkdirSync(path.join(source, "ledger"), { recursive: true });
      fs.appendFileSync(path.join(source, "ledger", "ingest.log"),
        `${stamp()}  ${event.padEnd(9)} ${name}${detail ? "  " + detail : ""}\n`);
    };
    const files = (stage) => {
      const dir = path.join(source, stage);
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => TEXT.test(f) && !f.startsWith(".")).sort() : [];
    };
    // Find a file by exact name, or by name without extension / slugged title, in any stage; failing
    // that, the one file whose name contains all the words given ("art of transmission").
    const locate = (name, loose_ok = true) => {
      if (!name) return null;
      const wanted = path.basename(String(name));
      const loose = slug(wanted.replace(TEXT, ""));
      for (const stage of STAGES) {
        for (const f of files(stage)) {
          if (f === wanted || slug(f.replace(TEXT, "")) === loose) return { stage, name: f, full: path.join(source, stage, f) };
        }
      }
      if (!loose_ok) return null;
      const want = loose.split("-").filter((w) => w && !["the", "a", "an", "of", "and"].includes(w));
      if (!want.length) return null;
      const hits = STAGES.flatMap((stage) => files(stage)
        .filter((f) => { const s = `-${slug(f.replace(TEXT, ""))}-`; return want.every((w) => s.includes(`-${w}-`)); })
        .map((f) => ({ stage, name: f, full: path.join(source, stage, f) })));
      return hits.length === 1 ? hits[0] : null;
    };
    // The Librarian's most recent real reply in this chat thread, read from AnythingLLM's own database,
    // so long text never has to be copied into a tool call. Replies to archive commands that change or
    // list files (draft, revise, edit, promote, publish, retract, audit) are skipped; replies to /read and
    // to free-form requests ("editorialize it") count.
    // The chat model set on this workspace (AnythingLLM's database), for the direct review call.
    const workspaceModel = () => new Promise((resolve) => {
      const workspace = Number(this.super?.handlerProps?.invocation?.workspace_id);
      if (!workspace) return resolve(null);
      const storage = process.env.STORAGE_DIR ||
        path.join(os.homedir(), "Library", "Application Support", "anythingllm-desktop", "storage");
      execFile("/usr/bin/sqlite3", ["-readonly", path.join(storage, "anythingllm.db"),
        `SELECT chatModel FROM workspaces WHERE id = ${workspace};`], (err, out) => resolve(err ? null : String(out).trim() || null));
    });
    const lastReply = () => new Promise((resolve) => {
      const inv = this.super?.handlerProps?.invocation || {};
      const workspace = Number(inv.workspace_id);
      if (!workspace) return resolve(null);
      const thread = inv.thread_id ? `= ${Number(inv.thread_id)}` : "IS NULL";
      const storage = process.env.STORAGE_DIR ||
        path.join(os.homedir(), "Library", "Application Support", "anythingllm-desktop", "storage");
      const sql = `SELECT id, prompt, response FROM workspace_chats WHERE workspaceId = ${workspace} ` +
        `AND thread_id ${thread} AND include = 1 ORDER BY id DESC LIMIT 25;`;
      execFile("/usr/bin/sqlite3", ["-readonly", "-json", path.join(storage, "anythingllm.db"), sql],
        { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve(null);
          let rows = [];
          try { rows = JSON.parse(stdout || "[]"); } catch { return resolve(null); }
          for (const row of rows) {
            const prompt = String(row.prompt || "").trim();
            if (SKIP_PROMPT.test(prompt)) continue;
            let reply = "";
            try { reply = JSON.parse(row.response || "{}").text || ""; } catch { continue; }
            reply = reply.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "").trim();
            // The confirmation after annotate is a status message, not text to save.
            if (/editor remarks?\b[^.]*\bto |No changes suggested for /i.test(reply) && /ledger\/backups|Obsidian/i.test(reply)) continue;
            if (reply) return resolve(reply);
          }
          resolve(null);
        });
    });
    // Canon entries synced into the workspace, read from canon_sync.sqlite (one row per document in
    // AnythingLLM's bibliotheca-canon folder). Matches a title (exact, then loosely), or a document file
    // name as shown under Upload Documents. A leading type word ("song The Crystal Caves") narrows it.
    const canonDb = (sql) => new Promise((resolve, reject) => {
      execFile("/usr/bin/sqlite3", ["-readonly", "-json", path.join(base, "canon_sync.sqlite"), sql],
        { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
          if (err) return reject(new Error(`could not read canon_sync.sqlite (${err.message.trim()})`));
          try { resolve(JSON.parse(stdout || "[]")); } catch { resolve([]); }
        });
    });
    const recall = async (query) => {
      const raw = String(query || "").trim().replace(/^["'“”]+|["'“”]+$/g, "");
      if (!raw) return "Recall needs a title or document name.";
      const rows = await canonDb("SELECT key, type, title, url, location FROM docs;");
      if (!rows.length) return "Nothing is synced yet. Run canon_sync.py first.";
      const types = [...new Set(rows.map((r) => r.type))];
      const asType = raw.toLowerCase().replace(/s$/, "").replace(/^(all|list)\s+/, "");
      if (types.includes(asType)) {
        const titles = rows.filter((r) => r.type === asType).map((r) => r.title).sort((a, b) => a.localeCompare(b));
        return `${titles.length} canon ${asType} entries:\n${titles.map((t) => `- ${t}`).join("\n")}`;
      }
      const uuidTail = /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      const find = (q, pool) => {
        const file = path.basename(q).replace(/\.json$/i, "");
        const byFile = pool.filter((r) => path.basename(r.location || "", ".json") === file);
        if (byFile.length) return byFile;
        const s = slug(file.replace(uuidTail, "").replace(/^raw-/, ""));
        const exact = pool.filter((r) => String(r.title).toLowerCase() === q.toLowerCase());
        if (exact.length) return exact;
        const same = pool.filter((r) => slug(r.title) === s);
        if (same.length) return same;
        const words = s.split("-").filter(Boolean);
        return pool.filter((r) => { const t = `-${slug(r.title)}-`; return words.every((w) => t.includes(`-${w}-`)); });
      };
      let hits = [];
      const m = raw.match(/^(\w+)[\s:]+(.+)$/);
      if (m && types.includes(m[1].toLowerCase())) hits = find(m[2].trim(), rows.filter((r) => r.type === m[1].toLowerCase()));
      if (!hits.length) hits = find(raw, rows);
      if (!hits.length) return `No canon entry matches '${raw}'. Recall a type on its own (song, fragment, annotation, album, collection, heading, section, manuscript) to list its titles.`;
      if (hits.length > 1) {
        const shown = hits.slice(0, 25).map((r) => `- ${r.type}: ${r.title}`).join("\n");
        return `'${raw}' matches ${hits.length} canon entries. Ask the user which one (they can put the type first, ` +
          `e.g. "${hits[0].type} ${hits[0].title}"):\n${shown}${hits.length > 25 ? "\n…" : ""}`;
      }
      const key = String(hits[0].key).replace(/'/g, "''");
      const [doc] = await canonDb(`SELECT type, title, url, location, text FROM docs WHERE key = '${key}';`);
      return `Canon entry (${doc.type}) "${doc.title}"${doc.url ? ` — ${doc.url}` : ""}\n` +
        `Document: ${doc.location}\n\n${doc.text}`;
    };
    const notFound = (name) => `No file named '${name}' in drafts, pending or canon. ` + listing();
    const listing = () => STAGES.map((s) => `${s}: ${files(s).join(", ") || "(empty)"}`).join("\n");

    // For read and revise, find the section wherever it ended up: the section field, the file name,
    // or the user's own message (the preset text plus what they typed, e.g. "… section I and …").
    let askedNothingElse = false;
    let pendingReview = null;
    if ((action === "read" || action === "revise" || action === "annotate") && file) {
      const fromFile = splitFileSection(file);
      if (fromFile.section && !locate(file) && locate(fromFile.file)) { file = fromFile.file; section = section || fromFile.section; }
      const users = (this.super?._chats || []).filter((c) => c.from === "USER");
      // The file's own name is not a section request ("my-story-part-1.md" is not "part 1").
      const hitName = locate(file)?.name;
      const said = String(users[users.length - 1]?.content || "")
        .split(String(file)).join(" ").split(hitName || "\u0000").join(" ").replace(/\S+\.(md|txt)\b/gi, " ");
      // What the user typed after the preset: from the file name onwards (the preset text ends with ":").
      const typed = said.includes(":") ? said.slice(said.lastIndexOf(":") + 1) : said.replace(/^@agent\s*/i, "").replace(/^\/\w+\s*/, "");
      if (!section) {
        // Brackets only in what the user typed; the preset text before it is not theirs.
        const w = said.match(SECTION_WORD);
        const m = sectionIn(typed) || (w ? { section: w[1] } : null);
        if (m) section = m.section;
      }
      // "/read file [1]" with nothing more: the request is the default, inline editorial remarks.
      const rest = typed.replace(SECTION_BRACKET, " ").replace(SECTION_WORD, " ")
        .replace(/\S+\.(md|txt)\b/gi, " ").split(/\s+/).filter(Boolean);
      const fileWords = slug(String(file).replace(TEXT, "")).split("-");
      askedNothingElse = rest.filter((w) => !fileWords.includes(slug(w))).length === 0;
    }

    try {
      STAGES.concat("ledger").forEach((s) => fs.mkdirSync(path.join(source, s), { recursive: true }));

      if (action === "list") return listing();

      if (action === "read") {
        const hit = locate(file);
        if (!hit) return notFound(file);
        const content = fs.readFileSync(hit.full, "utf8");
        const { sections } = splitSections(content);
        if (section) {
          if (!sections.length) return `${hit.name} has no section headings, so it can only be read whole (leave out the section).`;
          const found = findSection(sections, section);
          if (found.error) {
            return `Nothing was read: ${found.error} for '${section}' in ${hit.name}. Ask the user which section they mean. ` +
              `Its sections are:\n${outline(sections)}`;
          }
          const s = sections[found.index];
          // Recorded so a following /revise without a section goes to this section, not the whole file.
          ledger("read", `${hit.stage}/${hit.name}`, `section ${found.index + 1} "${s.heading.replace(/^#+\s*/, "")}"`);
          say(`read section ${found.index + 1} of ${hit.stage}/${hit.name}`);
          if (askedNothingElse) pendingReview = { hit, section: String(found.index + 1), text: `${s.heading}\n${forReview(s.body).trim()}` };
          else return `${hit.stage}/${hit.name}, section ${found.index + 1} of ${sections.length} ` +
            `(${words(s.body)} words). This is only that section, word for word; work on it alone.` +
            `\n\n${s.heading}\n${stripRemarks(s.body).trim()}`;
        }
        if (!pendingReview && words(content) > WHOLE_FILE_WORDS && sections.length > 1) {
          return `STOP. Nothing was read, and you have NOT seen any of ${hit.name}. It is ${words(content)} words, too long to ` +
            `work on whole. Do not write, quote, summarise or editorialise any of it. Reply only with this list of its sections ` +
            `and ask the user which one to read, e.g. "/read ${hit.name} section 1 …":\n${outline(sections)}`;
        }
        if (!pendingReview && askedNothingElse) pendingReview = { hit, section: null, text: forReview(content) };
        else if (!pendingReview) return `${hit.stage}/${hit.name}:\n\n${content}`;
      }

      if (action === "recall") return await recall(file || title);

      if (action === "draft") {
        if (!title) return "To start a draft I need a title.";
        // A title given as a file name ("to-bend-the-law.md") becomes "To Bend The Law".
        if (TEXT.test(String(title).trim()) || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(String(title).trim())) {
          title = String(title).trim().replace(TEXT, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        }
        const name = `${slug(title)}.md`;
        const existing = locate(name, false);
        if (existing) return `${existing.stage}/${existing.name} already exists. Use action revise to change it, or pick another title.`;
        let fromReply = false;
        if (use_last_reply || !String(text || "").trim()) {
          text = await lastReply();
          fromReply = true;
          if (!text) return "Nothing was saved: I could not find an earlier reply in this chat to save. Paste the text after /draft instead.";
        }
        let body = String(text).trim();
        const [first, ...rest] = body.split("\n");
        if (first.replace(/^(title:|#)\s*/i, "").trim().toLowerCase() === String(title).trim().toLowerCase()) {
          body = rest.join("\n").trim();  // The title was repeated as the text's first line.
        }
        fs.writeFileSync(path.join(source, "drafts", name), `# ${String(title).trim()}\n\n${body}\n`);
        ledger("drafted", `drafts/${name}`, `"${String(title).trim()}"${fromReply ? " (from previous reply)" : ""}`);
        say(`saved drafts/${name}`);
        return `Saved new draft drafts/${name} (${body.length} characters${fromReply ? ", taken from your previous reply" : ""}) ` +
          `and recorded it in the ledger. It begins: "${preview(body)}". The user can open it with /edit ${name}. Tell the user this exactly.`;
      }

      // The section last read from a file, from the ledger: where a following revise or annotate goes.
      const lastReadSection = (hit) => {
        const log = path.join(source, "ledger", "ingest.log");
        const mine = fs.existsSync(log)
          ? fs.readFileSync(log, "utf8").split("\n").filter((l) => l.includes(` ${hit.stage}/${hit.name}`))
          : [];
        const m = (mine[mine.length - 1] || "").match(/\s(?:read|annotated)\s+\S.*?\ssection (\d+) /);
        return m ? m[1] : null;
      };
      const backupOf = (hit, old) => {
        const dir = path.join(source, "ledger", "backups");
        fs.mkdirSync(dir, { recursive: true });
        const name = `${hit.name.replace(TEXT, "")}.${new Date().toISOString().replace(/[:.]/g, "-")}${path.extname(hit.name)}`;
        fs.writeFileSync(path.join(dir, name), old);
        return ` A copy of the previous version is in ledger/backups/${name}.`;
      };
      // Put editor remarks into a file (one section, or the whole of a short file) and save it.
      const annotate = (hit, wanted, list, how) => {
        if (hit.stage === "canon") return `${hit.name} is in canon waiting to sync. Promote it or edit it by hand.`;
        if (!list.length) return "Nothing was changed: no remarks were given. Send them one per line as [fix|consider|polish|praise] \"exact words\" => remark.";
        const n = list.filter((r) => !r.verdict).length;
        const verdict = list.find((r) => r.verdict);
        const old = fs.readFileSync(hit.full, "utf8");
        const parts = splitSections(old);
        let auto = false;
        if (!wanted && parts.sections.length > 1) { wanted = lastReadSection(hit); auto = !!wanted; }
        let where, result;
        if (wanted && parts.sections.length) {
          const found = findSection(parts.sections, wanted);
          if (found.error) return `Nothing was changed: ${found.error} for '${wanted}' in ${hit.name}. Its sections are:\n${outline(parts.sections)}`;
          const s = parts.sections[found.index];
          result = placeRemarks(s.body, list);
          parts.sections[found.index] = { heading: s.heading, body: result.body };
          where = `section ${found.index + 1} "${s.heading.replace(/^#+\s*/, "")}"`;
          var updated = joinSections(parts);
        } else {
          if (parts.sections.length > 1 && words(old) > WHOLE_FILE_WORDS) return `Nothing was changed: say which section of ${hit.name} the remarks are for. Its sections are:\n${outline(parts.sections)}`;
          result = placeRemarks(old, list);
          where = "the whole file";
          var updated = result.body.endsWith("\n") ? result.body : result.body + "\n";
        }
        const backupNote = backupOf(hit, old);
        fs.writeFileSync(hit.full, updated);
        ledger("annotated", `${hit.stage}/${hit.name}`, `${where === "the whole file" ? "" : where + " "}(${n} remarks${n ? ": " + tally(list) : ""}${verdict ? "; verdict " + verdict.level : ""}${how ? ", " + how : ""})`);
        say(`added ${n} editor remarks to ${hit.stage}/${hit.name}`);
        return `Added ${n} editor remark${n === 1 ? "" : "s"}${n ? ` (${tally(list)})` : ""}${verdict ? ` and the verdict "${verdict.level}"` : ""} to ${where} of ${hit.stage}/${hit.name}` +
          `${auto ? " (the section last read)" : ""}, each after the paragraph it concerns` +
          `${result.unplaced ? `; ${result.unplaced} could not be matched to a paragraph and went after the last one` : ""}. ` +
          `Earlier editor remarks there were replaced; the text itself is unchanged and the file is saved, so it shows in Obsidian now.` +
          `${backupNote} Tell the user this exactly, and nothing else.`;
      };

      if (action === "annotate") {
        const hit = locate(file);
        if (!hit) return notFound(file);
        return annotate(hit, section, parseRemarks(remarks || text), "");
      }

      // "/read file [n]" with nothing else asked: review the section with the loaded model, write the
      // remarks into the file after their paragraphs, and give the chat a one-line confirmation.
      if (pendingReview) {
        const { hit, section: sec, text: reviewed } = pendingReview;
        if (hit.stage === "canon") return `${hit.name} is in canon waiting to sync, so remarks can't be written into it. Promote it or edit it by hand.`;
        const model = (await workspaceModel()) || process.env.LMSTUDIO_MODEL_PREF;
        if (!model) return "Nothing was changed: I could not tell which LM Studio model to use for the review.";
        say(`reviewing ${sec ? `section ${sec} of ` : ""}${hit.name} with ${model}`);
        let raw;
        try { raw = await reviewText(reviewed, model, path.join(base, "prompts", "editor-remarks-prompt.txt"), path.join(source, "House Style.md")); }
        catch (e) { return `Nothing was changed: the review could not run (${e.message}). Tell the user this exactly.`; }
        const list = parseRemarks(raw).filter((r) => r.quote || r.verdict);
        if (!list.length) return `Nothing was changed: the review came back with no remarks or verdict in the expected form. Tell the user this exactly.`;
        const n = list.filter((r) => !r.verdict).length;
        const verdict = list.find((r) => r.verdict);
        const done = annotate(hit, sec, list, "reviewed");
        if (!done.startsWith("Added")) return done;
        const where = sec ? `section ${sec} of ${hit.name}` : hit.name;
        return `Done. Reply to the user with only this sentence, word for word, and nothing else: ` +
          `"${n ? `Added ${n} editor remark${n === 1 ? "" : "s"} (${tally(list)}) to ${where}` : `No changes suggested for ${where}`}` +
          `${verdict ? `; verdict: ${verdict.level}` : ""}. Open it in Obsidian to review."`;
      }

      if (action === "revise") {
        const hit = locate(file);
        if (!hit) return notFound(file);
        if (hit.stage === "canon") return `${hit.name} is in canon waiting to sync. Promote it or edit it by hand.`;
        let fromReply = false;
        if (use_last_reply || !String(text || "").trim()) {
          text = await lastReply();
          fromReply = true;
          if (!text) return "Nothing was changed: I could not find an earlier reply in this chat to use. Paste the new text after /revise instead.";
        }
        // A reply holding editor callouts is remarks on the text, wherever the model put them: place
        // each after its paragraph in the file's own text rather than saving the model's copy.
        if (/^>\s*\[!editor(?:\|[^\]\n]*)?\]/m.test(String(text))) return annotate(hit, section, parseRemarks(text), fromReply ? "from previous reply" : "");
        const old = fs.readFileSync(hit.full, "utf8");
        // No section given, but the last thing done to this file was reading one section: the reply
        // being saved is that section's, so revise that section rather than replace the whole file.
        let autoSection = false;
        if (!section) { section = lastReadSection(hit); autoSection = !!section; }
        // Keep a copy of the file before every revise, so a bad save can be undone.
        let backupNote = "";
        const saveBackup = () => {
          const dir = path.join(source, "ledger", "backups");
          fs.mkdirSync(dir, { recursive: true });
          const when = new Date().toISOString().replace(/[:.]/g, "-");
          const name = `${hit.name.replace(TEXT, "")}.${when}${path.extname(hit.name)}`;
          fs.writeFileSync(path.join(dir, name), old);
          backupNote = ` A copy of the previous version is in ledger/backups/${name}.`;
        };
        if (section) {
          // Replace one section's text and leave the rest of the file exactly as it was.
          const parts = splitSections(old);
          const { sections } = parts;
          if (!sections.length) return `Nothing was changed: ${hit.name} has no section headings. Revise the whole file instead.`;
          const found = findSection(sections, section);
          if (found.error) {
            return `Nothing was changed: ${found.error} for '${section}' in ${hit.name}. Ask the user which section they mean. ` +
              `Its sections are:\n${outline(sections)}`;
          }
          const s = sections[found.index];
          let body = String(text).trim();
          // If the reply contains the section's heading, keep only what follows it: that drops the
          // Librarian's greeting before the section and stops the heading being doubled.
          const bare = (l) => l.replace(/^#+\s*|\*+/g, "").trim().toLowerCase();
          const lines = body.split("\n");
          // Also accept the heading when the model has altered it (a remark added, words changed): same
          // heading level and same leading numeral ("### III. …") still counts as the section heading.
          const level = (s.heading.match(/^#+/) || [""])[0];
          const numeral = (l) => (bare(l).match(/^([ivxlc]+|\d+)[.:)\s]/) || [])[1];
          const at = lines.findIndex((l) => bare(l) === bare(s.heading) ||
            (level && (l.match(/^#+/) || [""])[0] === level && numeral(l) && numeral(l) === numeral(s.heading)));
          if (at >= 0) body = lines.slice(at + 1).join("\n").trim();
          // Text after a rule (*** or ---) is the Librarian's notes or sign-off, not the section: if the
          // section itself had no rule, cut at the first one, however long the notes; otherwise cut only
          // a short sign-off after the last one.
          const isRule = (l) => /^\s*([*_-])(\s*\1){2,}\s*$/.test(l);
          const tail = body.split("\n");
          let notesDropped = 0;
          const cut = s.body.split("\n").some(isRule)
            ? (() => { const r = tail.map(isRule).lastIndexOf(true); return r > 0 && words(tail.slice(r + 1).join(" ")) <= 80 ? r : -1; })()
            : tail.findIndex(isRule);
          if (cut > 0) { notesDropped = words(tail.slice(cut + 1).join(" ")); body = tail.slice(0, cut).join("\n").trim(); }
          if (!body) return "Nothing was changed: the new section text is empty.";
          // A blank line after the heading and before the next one (the last section ends with a newline).
          sections[found.index] = { heading: s.heading, body: `\n${body}\n` };
          saveBackup();
          fs.writeFileSync(hit.full, joinSections(parts));
          const label = s.heading.replace(/^#+\s*/, "");
          ledger("revised", `${hit.stage}/${hit.name}`, `section ${found.index + 1} "${label}"${fromReply ? " (from previous reply)" : ""}`);
          say(`revised section ${found.index + 1} of ${hit.stage}/${hit.name}`);
          return `Revised section ${found.index + 1} ("${label}") of ${hit.stage}/${hit.name} (${body.length} characters` +
            `${fromReply ? ", taken from your previous reply" : ""}${autoSection ? "; this was the section last read" : ""}); ` +
            `the other ${sections.length - 1} sections are unchanged. It now begins: "${preview(body)}".` +
            `${notesDropped ? ` ${notesDropped} words of notes after a *** or --- line in the reply were left out of the file.` : ""}${backupNote} Tell the user this exactly.`;
        }
        // Whole-file revise: refuse if it would throw away most of a sectioned file, which is what
        // happens when one section's reply is saved without naming the section.
        const oldSections = splitSections(old).sections;
        if (oldSections.length > 1) {
          const kept = oldSections.filter((x) => String(text).includes(x.heading.replace(/^#+\s*/, ""))).length;
          if (kept < oldSections.length / 2 && words(text) < words(old) * 0.6) {
            return `Nothing was changed: the new text has ${words(text)} words and ${kept} of the ${oldSections.length} section ` +
              `headings of ${hit.name} (${words(old)} words), so saving it would delete most of the file. If it is one ` +
              `section's revision, revise with that section, e.g. "/revise ${hit.name} section 2". Its sections are:\n${outline(oldSections)}`;
          }
        }
        // Keep the file's title line (Markdown '# Heading' or 'Title: …') unless the new text brings its own.
        const header = old.match(/^(Title:.*|# .*)\n/i);
        const body = String(text).trim();
        saveBackup();
        fs.writeFileSync(hit.full, (/^(title:|# )/i.test(body) || !header ? "" : header[0] + "\n") + body + "\n");
        ledger("revised", `${hit.stage}/${hit.name}`, fromReply ? "(from previous reply)" : "");
        say(`revised ${hit.stage}/${hit.name}`);
        return `Revised ${hit.stage}/${hit.name} (${body.length} characters${fromReply ? ", taken from your previous reply" : ""}) ` +
          `and recorded it in the ledger. It now begins: "${preview(body)}".${backupNote} Tell the user this exactly.`;
      }

      if (action === "promote" || action === "publish") {
        const hit = locate(file);
        if (!hit) return notFound(file);
        // One agent session can span several user messages, so key on the session and message count.
        const userTurns = (this.super?._chats || []).filter((c) => c.from === "USER").length;
        const run = `${this.super?.handlerProps?.invocation?.uuid || "run"}:${userTurns}`;
        const done = promotedThisRun.get(run) || new Set();
        if (done.has(hit.name)) {
          return `${hit.name} was already moved once in this request and is now in ${hit.stage}. ` +
            "Files move one stage per request. Do not call promote or publish again; tell the user where the file is now.";
        }
        // promote: drafts -> pending only. publish: pending -> canon only.
        if (action === "promote" && hit.stage !== "drafts") {
          return hit.stage === "pending"
            ? `${hit.name} is in pending. Nothing was moved. Moving it into canon is done with publish, which the user must ask for (/publish ${hit.name}).`
            : `${hit.name} is already in canon. Nothing was moved.`;
        }
        if (action === "publish" && hit.stage !== "pending") {
          return hit.stage === "drafts"
            ? `${hit.name} is still in drafts. Nothing was moved. It must be promoted to pending first (/promote ${hit.name}).`
            : `${hit.name} is already in canon. Nothing was moved; run canon_sync.py if it has not been ingested.`;
        }
        const to = NEXT[hit.stage];
        const dest = path.join(source, to, hit.name);
        const replaced = fs.existsSync(dest);
        fs.renameSync(hit.full, dest);
        done.add(hit.name);
        promotedThisRun.set(run, done);
        ledger(action === "publish" ? "published" : "promoted", `${hit.stage}/${hit.name} -> ${to}/`,
          replaced ? "(replaced older copy)" : "");
        say(`moved ${hit.name} to ${to}`);
        if (action === "promote") {
          return `Done: moved ${hit.name} from drafts to pending. This request is complete. ` +
            `Do not move it further; it stays in pending until the user publishes it (/publish ${hit.name}).`;
        }

        say("running canon_sync.py to ingest canon (this can take a minute)");
        const out = await runScript([]);
        if (out.err) {
          ledger("syncfail", `canon/${hit.name}`, out.err.message.split("\n")[0]);
          return `Moved ${hit.name} into canon, but the sync failed, so it is not in the workspace yet:\n${out.log.slice(-1500)}`;
        }
        return `Published ${hit.name} into canon and synced it into the workspace.\n${out.log.slice(-800)}`;
      }

      if (action === "edit") {
        // Open the file in Obsidian. With a vault name it opens in that vault (relative to source/);
        // without one Obsidian picks the vault that contains the path.
        const hit = locate(file);
        if (!hit) return notFound(file);
        const vault = (this.runtimeArgs?.OBSIDIAN_VAULT ?? "source").trim();
        const url = vault
          ? `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(`${hit.stage}/${hit.name}`)}`
          : `obsidian://open?path=${encodeURIComponent(hit.full)}`;
        const err = await new Promise((resolve) => execFile("/usr/bin/open", [url], (e) => resolve(e)));
        if (err) return `Could not open ${hit.stage}/${hit.name} in Obsidian: ${err.message}`;
        say(`opened ${hit.stage}/${hit.name} in Obsidian`);
        const note = hit.stage === "canon" ? " It is in canon, so edits there are picked up by the next sync." : "";
        return `Opened ${hit.stage}/${hit.name} in Obsidian. Nothing was moved or changed.${note}`;
      }

      if (action === "retract") {
        // Same as `python3 canon_sync.py retract <file>`: the script checks the name and refuses
        // while the file is still in source/canon, and it writes the ledger entry itself.
        if (!file) return "To retract I need the manuscript's file name, e.g. the-oculus-draconis.md.";
        // The script matches the name with or without its extension.
        const name = path.basename(String(file).trim());
        say(`running canon_sync.py retract ${name}`);
        const out = await runScript(["retract", name]);
        if (out.err) {
          const hint = /still exists/.test(out.log) ? " If it has already been ingested, run `python3 canon_sync.py gc` to clear it from canon, then retract again." : "";
          return `Nothing was retracted. ${out.log.slice(-1500)}${hint}`;
        }
        return `Retracted ${name}: it is no longer in the workspace.\n${out.log.slice(-800)}`;
      }

      return `Unknown action '${action}'. Use draft, revise, edit, promote, publish, retract, list or read.`;
    } catch (e) {
      return `The canon archive action failed: ${e.message}`;
    }
  },
};
