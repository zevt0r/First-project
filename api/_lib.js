// Общий слой: CORS, подпись токенов, хранилище (Upstash/Vercel KV, иначе память),
// а также АВТОНОМНЫЙ ДВИЖОК ТРИАЖА 109: LLM (строгая валидация) + детерминированный fallback + гео-дубликаты.
const crypto = require("crypto");
const SECRET = process.env.AUTH_SECRET || "demo-secret-change-me";
const USERS = {
  "040512500123": { pw: "resident123", role: "resident", name: "Житель (демо)" },
  "880915300456": { pw: "dispatch123", role: "dispatcher", name: "Диспетчер (демо)" }
};
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const mem = globalThis.__mem || (globalThis.__mem = {});

/* ---------- справочники ---------- */
const CATS = ["roads", "utilities", "lighting", "waste", "improvement", "transport", "heating", "ecology", "energy"];
const CAT_NAME = { roads: "Дороги", utilities: "Водоснабжение/Канализация", lighting: "Освещение", waste: "Санитария/ТБО", improvement: "Благоустройство", transport: "Транспорт", heating: "Теплоснабжение", ecology: "Экология", energy: "Энергетика" };
const DEP = { roads: "Управление автодорог", utilities: "Коммунальное управление (водоканал)", lighting: "Городское освещение", waste: "Санитарная служба", improvement: "Управление благоустройства", transport: "Отдел транспорта", heating: "Тепловые сети", ecology: "Экология", energy: "Электросети (аварийная служба)" };
const SET_NAME = { city: "город Кызылорда", district_center: "районный центр", aul: "ауыл / сельский округ" };
const STATUSES = ["Новое", "В работе", "Устранено", "На контроле", "Отклонено"];
const DONE = ["Устранено", "Отклонено"];
const LEGACY = { "Решено": "Устранено", "Передано бригаде": "В работе" };
const active = (r) => !DONE.includes(r.status);
const DAY = 864e5, DUP_RADIUS = 250, DUP_DAYS = 60;

/* ---------- хранилище ---------- */
async function kv(cmd) {
  const r = await fetch(URL_, { method: "POST", headers: { Authorization: "Bearer " + TOK }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
function norm(r) {
  if (LEGACY[r.status]) r.status = LEGACY[r.status];
  if (!r.ai_decision_status) r.ai_decision_status = r.status === "Новое" ? "pending_approval" : "approved";
  if (!r.repeat_count) r.repeat_count = 1;
  return r;
}
const db = {
  persistent: !!URL_,
  async all() {
    if (!URL_) return Object.values(mem).map(norm);
    const h = (await kv(["HGETALL", "reports"])) || [];
    const o = [];
    for (let i = 1; i < h.length; i += 2) o.push(norm(JSON.parse(h[i])));
    return o;
  },
  async get(id) {
    if (!URL_) return mem[id] ? norm(mem[id]) : null;
    const v = await kv(["HGET", "reports", id]);
    return v ? norm(JSON.parse(v)) : null;
  },
  async set(r) { return db.setMany([r]); },
  async setMany(list) {
    if (!URL_) { list.forEach((r) => (mem[r.id] = r)); return; }
    for (let i = 0; i < list.length; i += 100) {
      const cmd = ["HSET", "reports"];
      list.slice(i, i + 100).forEach((r) => cmd.push(r.id, JSON.stringify(r)));
      await kv(cmd);
    }
  },
  async del(id) { if (!URL_) delete mem[id]; else await kv(["HDEL", "reports", id]); },
  async clear() { if (!URL_) for (const k in mem) delete mem[k]; else await kv(["DEL", "reports"]); }
};

/* ---------- CORS (два домена, один бэкенд) ---------- */
// ALLOWED_ORIGINS="https://109-kyzylorda.kz,https://dispatch.109-kyzylorda.kz" (или "*"). Свой хост и localhost разрешены всегда.
function cors(req, res) {
  const o = req.headers.origin;
  if (o) {
    let ok = false;
    try {
      const list = String(process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
      const h = new URL(o).hostname;
      ok = list.includes("*") || list.includes(o) || list.includes(h) || ["localhost", "127.0.0.1"].includes(h) || String(req.headers.host || "").split(":")[0] === h;
    } catch {}
    if (ok) {
      res.setHeader("Access-Control-Allow-Origin", o);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
      res.setHeader("Access-Control-Max-Age", "86400");
    }
  }
  if (req.method === "OPTIONS") { res.status(204).end(); return true; }
  return false;
}

/* ---------- токены ---------- */
const b64 = (s) => Buffer.from(s).toString("base64url");
const mac = (s) => crypto.createHmac("sha256", SECRET).update(s).digest("base64url");
function sign(p) { const s = b64(JSON.stringify({ ...p, exp: Date.now() + 7 * DAY })); return s + "." + mac(s); }
function auth(req) {
  const [s, m] = String(req.headers.authorization || "").replace(/^Bearer /, "").split(".");
  if (!s || !m) return null;
  const a = Buffer.from(m), b = Buffer.from(mac(s));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(s, "base64url").toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
function body(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch { b = {}; } }
  return b || {};
}

/* ---------- гео ---------- */
function hav(a, b) {
  const k = Math.PI / 180, dl = (b.lat - a.lat) * k, dn = (b.lng - a.lng) * k;
  const x = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin(dn / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}
// Приблизительные центры (для эвристики типа населённого пункта)
const CENTERS = [
  [44.8488, 65.4823, 14000, "city"], [46.7917, 61.6667, 7000, "district_center"], [45.7667, 62.1167, 6000, "district_center"],
  [45.4903, 64.0803, 6000, "district_center"], [45.0553, 64.6975, 6000, "district_center"], [44.1661, 66.75, 7000, "district_center"]
];
function settlement(lat, lng, text) {
  const c = CENTERS.find((x) => hav({ lat, lng }, { lat: x[0], lng: x[1] }) <= x[2]);
  if (c) return c[3];
  return "aul";
}

/* ---------- текст: правила RU/KZ ---------- */
const KW = {
  roads: /яма|ямы|ямк|выбоин|асфальт|дорог|провал|проезж|шұңқыр|жол\b|жолда|асфальт/,
  utilities: /водопровод|канализ|труб|прорыв|прорвал|люк|колодец|нет воды|нет холодной|горяч\w* вод|холодн\w* вод|сточн|су жоқ|сусыз|құбыр|кәріз|жарылды/,
  lighting: /фонар|освещени|уличн\w* свет|не горит|тёмн|темн|шам\b|шам |жарық|жарык/,
  waste: /мусор|контейнер|свалк|твердые бытов|тбо|отход|қоқыс|қоқыc/,
  improvement: /площадк|скамей|тротуар|сквер|газон|пандус|благоустр|озелен|деревь|дерево|алаң|орындық|ағаш/,
  transport: /автобус|остановк|маршрут|светофор|транспорт|аялдама|бағдаршам/,
  heating: /батаре|отопл|тепл|котельн|радиатор|жылу|суық/,
  ecology: /дым|запах|выброс|гарь|смог|түтін|иіс|сасық|жағ/,
  energy: /электр|трансформатор|обрыв\w* провод|замыкан|нет света|отключили свет|подстанц|қуат|ток бойынша/
};
const EMG = /открыт\w* люк|люк открыт|без крышки|прорыв|прорвал|хлещ|затопл|обрыв\w* провод|искр|замыкан|газ\b|провал|взрыв|пожар|возгоран|экстренн|ашық люк|жарылды|су басты|ұшқын|өрт/;
const KIDS = /дет[иеяь]|ребён|ребен|школ|садик|больниц|поликлиник|бала|мектеп|аурухана/;
const LONG = /второй день|третий день|неделю|недели|несколько дней|давно|апта|бірнеше күн|екінші күн/;
const BASE = { roads: 5, utilities: 6, lighting: 4, waste: 3, improvement: 2, transport: 3, heating: 6, ecology: 4, energy: 6 };
const SLA_BASE = { roads: 72, utilities: 24, lighting: 24, waste: 48, improvement: 120, transport: 72, heating: 12, ecology: 48, energy: 12 };
const PLAN = {
  roads: "Выслать бригаду дорожного ремонта: оградить опасный участок и выполнить ямочный ремонт",
  utilities: "Направить аварийную бригаду водоканала: локализовать утечку, при открытом люке немедленно оградить и установить крышку",
  lighting: "Направить электромонтёров городского освещения: проверить линию и светильники, заменить неисправные элементы",
  waste: "Назначить внеплановый вывоз ТБО и проверить контейнерную площадку",
  improvement: "Передать в управление благоустройства: осмотр объекта, дефектная ведомость и включение в план ремонта",
  transport: "Передать в отдел транспорта: проверить маршрут или остановку и уведомить перевозчика",
  heating: "Направить дежурную бригаду тепловых сетей: проверить подачу теплоносителя и параметры в доме",
  ecology: "Направить инспектора экологии на выезд для фиксации источника и составления акта",
  energy: "Направить аварийную бригаду электросетей: обесточить опасный участок, оградить и устранить неисправность"
};
function cleanText(t) {
  return String(t || "").split("\n").filter((l) => !/^Пометка:/.test(l)).map((l) => l.replace(/^(Проблема|Описание):\s*/, "")).join(". ").replace(/\s+/g, " ").trim();
}
function rulesClassify(text) {
  const t = String(text || "").toLowerCase();
  let cat = "improvement", hits = 0, others = 0;
  for (const c of CATS) {
    const m = t.match(new RegExp(KW[c].source, "g"));
    if (m) others++;
    if (m && m.length > hits) { hits = m.length; cat = c; }
  }
  return { cat, hits, others: others - (hits ? 1 : 0), emergency: EMG.test(t) };
}
function detectLang(text) {
  const t = String(text || "").toLowerCase();
  const kk = (t.match(/[әіңғүұқөһ]/g) || []).length, kkw = /(жоқ|бар\b|көше|қоқыс|шам\b|жылу|аулада|болды|сынған|бұзылған|толып|шығарылмады|жарылды|кестеге)/.test(t);
  const ru = /(^|\s)(не|нет|на|уже|во|двор|улиц\w*|возле|дом)(\s|$)/.test(t);
  if (kk >= 2 || kkw) return ru ? "mixed" : "kk";
  return "ru";
}
const replyLang = (r) => (r.language === "kk" || r.language === "mixed" ? "kk" : "ru");
function jacc(a, b) {
  const f = (s) => new Set(cleanText(s).toLowerCase().split(/[^а-яёәіңғүұқөһ]+/).filter((w) => w.length > 3));
  const x = f(a), y = f(b);
  if (!x.size || !y.size) return 0;
  let n = 0; x.forEach((w) => y.has(w) && n++);
  return n / (x.size + y.size - n);
}

/* ---------- приоритет, SLA, ведомство, тексты ---------- */
const LEVELS = (s) => (s >= 9 ? ["Критично", "critical"] : s >= 7 ? ["Высокий", "high"] : s >= 4 ? ["Средний", "medium"] : ["Низкий", "low"]);
function slaText(h, lang) {
  if (lang === "kk") return h < 24 ? h + " сағат" : Math.round(h / 24) + " тәулік";
  return h < 24 ? h + " ч" : Math.round(h / 24) + " сут";
}
function prioritize(r) {
  if (r.manual_priority) { r.sla_due = r.ts + r.sla_hours * 36e5; return r; }
  const why = [], mo = new Date(r.ts).getMonth(), c = r.cat, t = String(r.text || "").toLowerCase();
  let s = BASE[c] || 3;
  const llm = Math.round(+r.llm_urgency);
  if (llm >= 1 && llm <= 10) { s = Math.round((s + llm) / 2); why.push("оценка ИИ " + llm + "/10"); }
  if (r.emergency) { s += 3; why.push("риск для людей/инфраструктуры (аварийный признак)"); }
  if (KIDS.test(t)) { s += 1; why.push("рядом дети/соцобъекты"); }
  if (LONG.test(t)) { s += 1; why.push("проблема длится давно"); }
  const winter = mo === 11 || mo <= 1, summer = mo >= 5 && mo <= 7;
  if (winter && (c === "heating" || c === "utilities" || c === "energy")) { s += 1; why.push("зимний сезон (риск замерзания/отключений)"); }
  if (winter && c === "lighting") { s += 1; why.push("короткий световой день"); }
  if ((mo === 2 || mo === 3) && c === "roads") { s += 1; why.push("весенний разгар разрушения покрытия"); }
  if (summer && (c === "waste" || c === "ecology")) { s += 1; why.push("летняя жара усиливает запах и риски"); }
  const rc = r.repeat_count || 1;
  if (rc > 1) { const b = Math.min(2, rc - 1); s += b; why.push("повторные обращения по точке ×" + rc); }
  if (r.is_repeat_hotspot) { s += 2; why.push("повторный очаг: проблема вернулась после закрытия"); }
  s = Math.min(10, Math.max(1, s));
  r.priority_score = s;
  const [lvl, crit] = LEVELS(s);
  r.priority_level = lvl; r.crit = crit; r.urg = Math.min(5, Math.ceil(s / 2));
  let h = SLA_BASE[c] || 48;
  if (r.emergency || s >= 9) h = c === "roads" ? 4 : 2;
  else if (rc > 1 || r.is_repeat_hotspot) h = Math.max(2, Math.round(h / 2));
  if (r.settlement_type === "aul") h = Math.round(h * 1.5);
  r.sla_hours = h; r.sla_due = r.ts + h * 36e5; r.ai_reasons = why;
  return r;
}
const depFor = (r) => DEP[r.cat] + (r.settlement_type === "city" ? "" : " · через акимат (" + SET_NAME[r.settlement_type] + ")");
function planFor(r) {
  const pre = r.priority_level === "Критично" ? "СРОЧНО: " : r.is_repeat_hotspot ? "ПОВТОРНЫЙ ОЧАГ: " : (r.repeat_count || 1) > 1 ? "×" + r.repeat_count + " обращений: " : "";
  const base = r.llm_plan || PLAN[r.cat];
  return `${pre}${base.replace(/[.\s]+$/, "")}. Точка: ${(+r.lat).toFixed(5)}, ${(+r.lng).toFixed(5)} (${SET_NAME[r.settlement_type]}). Срок: ${slaText(r.sla_hours, "ru")}.`;
}
function replyDraft(r) {
  const kk = replyLang(r) === "kk", sla = slaText(r.sla_hours, kk ? "kk" : "ru");
  if (r.merged_into) return kk
    ? `Сәлеметсіз бе! Сіздің №${r.id} өтінішіңіз осы нүктедегі бұрын түскен өтінішпен біріктірілді (№${r.merged_into}). ${DEP[r.cat]} мәселемен айналысуда, мерзімі — ${sla}.`
    : `Здравствуйте! Ваше обращение №${r.id} объединено с ранее поступившим по этой же точке (№${r.merged_into}). Проблемой занимается «${DEP[r.cat]}», срок — ${sla}.`;
  if (r.llm_reply) return r.llm_reply;
  return kk
    ? `Сәлеметсіз бе! Сіздің №${r.id} өтінішіңіз қабылданды және «${DEP[r.cat]}» қызметіне жіберілді. Орындау мерзімі — ${sla}. Мәртебені порталдан қадағалаңыз.`
    : `Здравствуйте! Ваше обращение №${r.id} принято и передано в «${DEP[r.cat]}». Ожидаемый срок устранения — ${sla}. Статус можно отслеживать на портале.`;
}
function statusReply(r, st) {
  const kk = replyLang(r) === "kk";
  const M = {
    "В работе": [r.citizen_reply_draft, r.citizen_reply_draft],
    "Устранено": ["Проблема по вашему обращению устранена. Спасибо, что помогаете делать город лучше!", "Өтініш бойынша мәселе шешілді. Қаланы жақсартуға көмектескеніңіз үшін рахмет!"],
    "На контроле": ["Работы выполнены, но точка взята на повторный контроль: служба проверит её ещё раз.", "Жұмыс орындалды, бірақ нүкте қайта бақылауға алынды."],
    "Отклонено": ["Обращение рассмотрено и отклонено. При необходимости подайте новое с уточнением.", "Өтініш қарастырылып, қабылданбады. Қажет болса, нақтылап жаңа өтініш жіберіңіз."]
  };
  return (M[st] || M["В работе"])[kk ? 1 : 0];
}

/* ---------- LLM (Groq -> Gemini), строгая валидация JSON ---------- */
const GEMINI = ["gemini-3.5-flash-lite", "gemini-2.0-flash", "gemini-flash-latest"];
const GROQ_VISION = ["meta-llama/llama-4-scout-17b-16e-instruct"];
const GROQ_TEXT = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parseJSON = (s) => JSON.parse(String(s).replace(/```json|```/g, "").trim());
const str = (v, n) => String(v ?? "").slice(0, n);

function validateLLM(o) {
  if (!o || typeof o !== "object" || !CATS.includes(o.category)) return null;   // строго: без валидной категории ответ не принимаем
  const num = (v, a, b, d) => { v = +v; return isFinite(v) ? Math.min(b, Math.max(a, v)) : d; };
  return {
    category: o.category,
    summary: typeof o.summary === "string" && o.summary.trim().length >= 3 ? str(o.summary.trim(), 240) : null,
    urgency: num(o.urgency, 1, 10, null),
    emergency: o.is_emergency === true,
    photo_description: typeof o.photo_description === "string" ? str(o.photo_description, 300) : null,
    photo_matches_text: o.photo_matches_text === true ? true : o.photo_matches_text === false ? false : null,
    duplicate_of: typeof o.duplicate_of === "string" ? o.duplicate_of : null,
    plan: typeof o.action_plan === "string" && o.action_plan.length > 10 ? str(o.action_plan, 400) : null,
    reply: typeof o.reply === "string" && o.reply.length > 10 ? str(o.reply, 600) : null,
    language: ["ru", "kk", "mixed"].includes(o.language) ? o.language : null,
    confidence: num(o.confidence, 0, 100, null)
  };
}
function prompt(text, near, hasPhoto, ctx) {
  return `Ты автономный диспетчер службы 109 (Кызылординская область). Текст на русском, казахском или смешанный.
Обращение: """${text}"""
Дата: ${new Date(ctx.ts).toISOString().slice(0, 10)}. Тип места: ${SET_NAME[ctx.settlement]}.
Похожие заявки в радиусе 250 м за 60 дней: ${JSON.stringify(near.slice(0, 6).map((o) => ({ id: o.id, text: str(cleanText(o.text), 140), category: o.cat, status: o.status })))}
${hasPhoto ? "Приложено фото." : "Фото нет."}
Верни ТОЛЬКО JSON: category (${CATS.join("|")}), summary (чистое резюме для оператора, до 200 символов, по-русски),
urgency (1-10, учти риск для людей, инфраструктуру и сезон), is_emergency (bool), photo_description (1 фраза или null),
photo_matches_text (true|false|null; false только если фото явно не про проблему), duplicate_of (id из списка, если та же проблема, иначе null),
action_plan (поручение бригаде, 1-2 предложения), reply (вежливый ответ жителю 2 предложения на языке обращения), language (ru|kk|mixed), confidence (0-100).`;
}
async function callGemini(model, parts, signal) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: "application/json", temperature: 0.2 } })
  });
  if (!r.ok) { const e = new Error(`${model} HTTP ${r.status}`); e.status = r.status; throw e; }
  const s = (await r.json())?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!s) throw new Error(model + ": пустой ответ");
  return parseJSON(s);
}
async function viaGemini(p, photo, deadline) {
  const parts = [{ text: p }], m = photo && photo.match(/^data:(.+?);base64,(.+)$/);
  if (m) parts.push({ inline_data: { mime_type: m[1], data: m[2] } });
  let err = "";
  for (const model of GEMINI) for (let a = 0; a < 2; a++) {
    if (Date.now() > deadline) throw new Error(err + "deadline");
    try {
      const v = validateLLM(await callGemini(model, parts, AbortSignal.timeout(Math.max(1500, Math.min(6500, deadline - Date.now())))));
      if (!v) throw new Error(model + ": невалидный JSON-контракт");
      v.provider = "gemini:" + model; v.sawPhoto = !!m; return v;
    } catch (e) { err += e.message + " | "; if (e.status === 429 || e.status === 503) { await sleep(500); continue; } break; }
  }
  throw new Error(err);
}
async function viaGroq(p, photo, deadline) {
  let err = "";
  for (const model of photo ? GROQ_VISION.concat(GROQ_TEXT) : GROQ_TEXT) {
    if (Date.now() > deadline) throw new Error(err + "deadline");
    const img = photo && GROQ_VISION.includes(model);
    try {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST", signal: AbortSignal.timeout(Math.max(1500, Math.min(6500, deadline - Date.now()))),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.GROQ_API_KEY },
        body: JSON.stringify({ model, temperature: 0.2, response_format: { type: "json_object" }, messages: [{ role: "system", content: "Отвечай только валидным JSON." }, { role: "user", content: img ? [{ type: "text", text: p }, { type: "image_url", image_url: { url: photo } }] : p }] })
      });
      if (!r.ok) throw new Error(`${model} HTTP ${r.status}`);
      const v = validateLLM(parseJSON((await r.json()).choices[0].message.content));
      if (!v) throw new Error(model + ": невалидный JSON-контракт");
      v.provider = "groq:" + model; v.sawPhoto = !!img; return v;
    } catch (e) { err += e.message + " | "; }
  }
  throw new Error(err);
}

/* ---------- анализ текста: LLM + правила ---------- */
async function analyzeText(text, photo, near, ctx, noLLM) {
  const rl = rulesClassify(text), lang = detectLang(text);
  let llm = null, err = "";
  if (!noLLM && (process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY)) {
    const p = prompt(text, near, !!photo, ctx), deadline = Date.now() + 12000;
    const chain = [];
    if (process.env.GROQ_API_KEY) chain.push(viaGroq);
    if (process.env.GEMINI_API_KEY) chain.push(viaGemini);
    for (const f of chain) { try { llm = await f(p, photo, deadline); break; } catch (e) { err += e.message + " || "; } }
  }
  const rConf = !rl.hits ? 42 : rl.others ? 70 : rl.hits >= 2 ? 95 : 91;   // однозначное совпадение = высокая уверенность
  let cat = rl.cat, conf = rConf, provider = "rules";
  if (llm) {
    provider = llm.provider;
    cat = llm.category;
    const lc = llm.confidence ?? 75;
    conf = cat === rl.cat && rl.hits ? Math.min(98, Math.max(lc, 85) + 3) : Math.min(lc, 75);
  }
  return {
    cat, confidence: Math.round(conf), provider, fallback: !llm, error: err.slice(0, 200),
    language: llm?.language || lang,
    emergency: rl.emergency || !!llm?.emergency,
    summary: llm?.summary || str(cleanText(text), 200),
    urgency: llm?.urgency ?? null, plan: llm?.plan || null, reply: llm?.reply || null,
    duplicate_of: llm?.duplicate_of || null,
    photo_description: photo && llm?.sawPhoto ? llm.photo_description : null,
    photo_matches_text: photo && llm?.sawPhoto ? llm.photo_matches_text : null
  };
}

/* ---------- создание заявки: триаж + склейка дубликатов + повторные очаги ---------- */
async function createReport(inp, all, opt = {}) {
  const ts = inp.ts || Date.now(), here = { lat: inp.lat, lng: inp.lng };
  const roots = all.filter((o) => !o.merged_into && Math.abs(o.ts - ts) <= DUP_DAYS * DAY && hav(here, o) <= DUP_RADIUS);
  const set = settlement(inp.lat, inp.lng, inp.text);
  const t = await analyzeText(inp.text, inp.photo, roots, { ts, settlement: set }, opt.noLLM);
  if (t.photo_matches_text === false) return { mismatch: true, t };
  const r = {
    id: inp.id, ts, iin: inp.iin, author: inp.author, text: inp.text, lat: inp.lat, lng: inp.lng, cat: t.cat,
    status: "Новое", comment: "", settlement_type: set, summary: t.summary, language: t.language, emergency: t.emergency,
    ai_confidence: t.confidence, ai_provider: t.provider, ai_fallback: t.fallback, llm_urgency: t.urgency, llm_plan: t.plan, llm_reply: t.reply,
    photo_description: t.photo_description, repeat_count: 1, merged_ids: [], is_repeat_hotspot: false, ai_decision_status: "pending_approval", citizen_reply: ""
  };
  if (inp.seed) { r.seeded = true; r.dist = inp.dist; }
  const sim = roots.filter((o) => o.cat === r.cat || o.id === t.duplicate_of || jacc(o.text, r.text) >= 0.5);
  const act = sim.filter(active).sort((a, b) => hav(here, a) - hav(here, b))[0];
  const closed = sim.filter((o) => o.status === "Устранено");
  let parent = null;
  if (act) {
    parent = act; r.merged_into = act.id; r.duplicate_of = act.id; r.dup_dist = Math.round(hav(here, act));
    act.repeat_count = (act.repeat_count || 1) + 1; (act.merged_ids = act.merged_ids || []).push(r.id); act.updated = Date.now();
    r.status = act.status; r.ai_decision_status = act.ai_decision_status;
    r.repeat_count = act.repeat_count;
  } else if (closed.length) {
    r.is_repeat_hotspot = true; r.repeat_count = closed.length + 1; r.hotspot_of = closed.map((x) => x.id).slice(0, 5);
  }
  prioritize(r);
  if (parent) { prioritize(parent); parent.dep = depFor(parent); parent.ai_action_plan = planFor(parent); parent.citizen_reply_draft = replyDraft(parent); }
  r.dep = depFor(r); r.ai_action_plan = planFor(r); r.citizen_reply_draft = replyDraft(r);
  if (parent && parent.ai_decision_status !== "pending_approval") r.citizen_reply = r.citizen_reply_draft;
  return { report: r, parent, t };
}

/* ---------- решения диспетчера ---------- */
function approve(r, by, all) {
  const now = Date.now();
  r.status = "В работе"; r.ai_decision_status = by === "auto" ? "auto_approved" : "approved";
  r.citizen_reply = r.citizen_reply_draft; r.approved_ts = now; r.approved_by = by; r.updated = now;
  propagate(r, all);
}
function propagate(p, all) {
  all.filter((o) => o.merged_into === p.id).forEach((c) => {
    c.status = p.status; c.ai_decision_status = p.ai_decision_status === "pending_approval" ? "pending_approval" : "approved";
    if (c.ai_decision_status === "approved") c.citizen_reply = p.status === "В работе" ? c.citizen_reply_draft : statusReply(c, p.status);
    c.updated = Date.now();
  });
}
// Что видит житель: без внутренних полей ИИ и без неподтверждённого черновика
function publicView(r) {
  const review = r.ai_decision_status === "pending_approval", ok = !review;
  return {
    id: r.id, ts: r.ts, text: r.text, lat: r.lat, lng: r.lng, cat: r.cat, status: r.status, updated: r.updated || r.ts,
    stage: review ? "review" : "accepted", dep: ok ? r.dep : "", sla_due: ok && active(r) ? r.sla_due : null,
    citizen_reply: ok ? r.citizen_reply || "" : "", merged: !!r.merged_into
  };
}

module.exports = {
  USERS, db, sign, auth, body, cors, CATS, CAT_NAME, STATUSES, DONE, active, hav, DAY,
  createReport, approve, propagate, prioritize, planFor, replyDraft, depFor, statusReply, publicView, analyzeText, settlement, cleanText, str
};
