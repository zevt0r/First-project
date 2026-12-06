// POST /api/analyze { text, photo?, lat?, lng? } -> предпросмотр вердикта ИИ без сохранения (LLM -> детерминированный fallback).
// GET -> какие ключи заданы. Основной триаж выполняется автоматически в POST /api/reports.
const { db, auth, body, cors, analyzeText, settlement, hav, DAY, CAT_NAME, depFor, prioritize, planFor, replyDraft } = require("./_lib");
module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method === "GET") return res.status(200).json({ GROQ_API_KEY: !!process.env.GROQ_API_KEY, GEMINI_API_KEY: !!process.env.GEMINI_API_KEY });
  if (!auth(req)) return res.status(401).json({ error: "Требуется вход" });
  const { text, photo, lat, lng } = body(req);
  if (!text) return res.status(400).json({ error: "Пустой текст" });
  const here = { lat: +lat || 44.8488, lng: +lng || 65.4823 }, ts = Date.now();
  const near = (await db.all()).filter((o) => !o.merged_into && Math.abs(o.ts - ts) <= 60 * DAY && hav(here, o) <= 250);
  const set = settlement(here.lat, here.lng, text), t = await analyzeText(String(text).slice(0, 2000), photo, near, { ts, settlement: set });
  const r = { id: "PREVIEW", ts, text, ...here, cat: t.cat, settlement_type: set, language: t.language, emergency: t.emergency, llm_urgency: t.urgency, llm_plan: t.plan, llm_reply: t.reply, repeat_count: 1 };
  prioritize(r); r.dep = depFor(r);
  res.status(200).json({ category: t.cat, category_name: CAT_NAME[t.cat], summary: t.summary, settlement_type: set, priority_score: r.priority_score, priority_level: r.priority_level, sla_hours: r.sla_hours, department: r.dep,
    ai_action_plan: planFor(r), citizen_reply_draft: replyDraft(r), ai_confidence: t.confidence, language: t.language, photo_description: t.photo_description, photo_matches_text: t.photo_matches_text, duplicates_nearby: near.map((o) => o.id), provider: t.provider, fallback: t.fallback });
};
