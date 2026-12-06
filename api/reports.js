// GET (диспетчер: вся база + ?since= для синхронизации; житель: только свои, без внутренностей ИИ; ?map=1 — анонимные точки)
// POST (житель: новая заявка -> авто-триаж; ?seed=1 диспетчер: стартовый датасет; ?bulk=approve&min=90 диспетчер: массовое подтверждение)
// PATCH ?id= (диспетчер: approve / статус / корректировка), DELETE ?id= или ?all=1 (диспетчер)
const L = require("./_lib");
const { db, auth, body, cors, CATS, STATUSES, active, createReport, approve, propagate, prioritize, planFor, replyDraft, depFor, statusReply, publicView, str } = L;
const CRIT_SCORE = { critical: 9, high: 7, medium: 5, low: 2 };
const hash = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  const u = auth(req);
  if (!u) return res.status(401).json({ error: "Требуется вход" });
  const d = u.role === "dispatcher", b = body(req), q = req.query || {}, id = q.id;
  try {
    if (req.method === "GET") {
      const all = await db.all();
      if (q.map) {
        const points = all.filter((r) => !r.merged_into).map((r) => ({ id: r.id, lat: r.lat, lng: r.lng, cat: r.cat, status: r.status, ts: r.ts, w: r.repeat_count || 1 }));
        return res.status(200).json({ points, persistent: db.persistent });
      }
      if (!d) return res.status(200).json({ reports: all.filter((r) => r.iin === u.iin).sort((a, b) => b.ts - a.ts).map(publicView), persistent: db.persistent });
      const since = +q.since || 0;
      const list = since ? all.filter((r) => (r.updated || r.ts) >= since) : all;
      return res.status(200).json({ reports: list, total: all.length, incremental: !!since, persistent: db.persistent, server_ts: Date.now() });
    }

    if (req.method === "POST") {
      // --- стартовый датасет: диспетчер присылает public/reports.json, сервер прогоняет детерминированный триаж ---
      if (q.seed) {
        if (!d) return res.status(403).json({ error: "Только для диспетчера" });
        const all = await db.all();
        if (all.some((r) => r.seeded) && !q.force) return res.status(200).json({ seeded: 0, total: all.length, already: true });
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 1000).sort((x, y) => y.days - x.days), now = Date.now(), touched = new Map();
        for (const it of items) {
          const lat = +it.lat, lng = +it.lng, text = str(it.text, 2000);
          if (!text || !isFinite(lat) || !isFinite(lng)) continue;
          const h = hash(it.id) % 10, ts = now - (+it.days || 0) * L.DAY - (h * 37 % 20) * 36e5;
          const out = await createReport({ id: str(it.id, 20) || "S" + h, ts, iin: "seed", author: "Демо-датасет", text, lat, lng, seed: true, dist: it.dist }, all, { noLLM: true });
          if (out.mismatch) continue;
          const r = out.report;
          if (!r.merged_into) {
            const days = +it.days || 0;
            const fin = days >= 30 ? (h < 7 ? "Устранено" : "В работе") : days >= 14 ? (h < 4 ? "Устранено" : h < 8 ? "В работе" : "") : (h < 2 ? "В работе" : "");
            if (fin) { r.status = fin; r.ai_decision_status = "approved"; r.approved_by = "seed"; r.approved_ts = ts + 36e5; r.citizen_reply = fin === "В работе" ? r.citizen_reply_draft : statusReply(r, fin); r.updated = ts + 36e5; }
          }
          all.push(r); touched.set(r.id, r); if (out.parent) touched.set(out.parent.id, out.parent);
        }
        await db.setMany([...touched.values()]);
        return res.status(200).json({ seeded: items.length, total: all.length });
      }
      // --- массовое подтверждение: уверенность выше порога, не «Критично» и не повторный очаг ---
      if (q.bulk === "approve") {
        if (!d) return res.status(403).json({ error: "Только для диспетчера" });
        const min = Math.min(99, Math.max(0, +q.min || 90)), all = await db.all(), ids = [];
        let manual = 0;
        for (const r of all) {
          if (r.ai_decision_status !== "pending_approval" || r.merged_into) continue;
          if (r.ai_confidence > min && r.priority_level !== "Критично" && !r.is_repeat_hotspot) { approve(r, "auto", all); ids.push(r.id); } else manual++;
        }
        const touched = all.filter((r) => ids.includes(r.id) || (r.merged_into && ids.includes(r.merged_into)));
        await db.setMany(touched);
        return res.status(200).json({ approved: ids.length, manual, ids });
      }
      // --- новая жалоба жителя -> авто-триаж ---
      const lat = +b.lat, lng = +b.lng, text = str(b.text, 2000).trim();
      if (!text || !isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: "Нужны текст и координаты" });
      const all = await db.all();
      const rid = "R" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase();
      const out = await createReport({ id: rid, iin: u.iin, author: u.name, text, lat, lng, photo: typeof b.photo === "string" && b.photo.startsWith("data:image/") ? b.photo : null }, all);
      if (out.mismatch) return res.status(422).json({ error: "Фото не соответствует описанию", photo_description: out.t.photo_description });
      await db.setMany(out.parent ? [out.report, out.parent] : [out.report]);
      return res.status(201).json({ report: publicView(out.report), info: { cat: out.report.cat, merged: !!out.report.merged_into, photo_description: out.report.photo_description, fallback: out.t.fallback } });
    }

    if (!d) return res.status(403).json({ error: "Только для диспетчера" });
    if (req.method === "PATCH") {
      const r = id && (await db.get(id));
      if (!r) return res.status(404).json({ error: "Заявка не найдена" });
      const all = await db.all(), cur = all.find((x) => x.id === id) || r;
      // 1) ручная корректировка (спойлер «Скорректировать»)
      if (b.cat && CATS.includes(b.cat) && b.cat !== cur.cat) { cur.cat = b.cat; cur.dep = depFor(cur); cur.corrected = true; prioritize(cur); cur.ai_action_plan = planFor(cur); cur.citizen_reply_draft = replyDraft(cur); }
      if (CRIT_SCORE[b.crit] && b.crit !== cur.crit) { cur.manual_priority = true; cur.priority_score = CRIT_SCORE[b.crit]; cur.crit = b.crit; cur.priority_level = { critical: "Критично", high: "Высокий", medium: "Средний", low: "Низкий" }[b.crit]; cur.urg = Math.ceil(cur.priority_score / 2); cur.corrected = true; cur.ai_action_plan = planFor(cur); }
      if (b.dep !== undefined) cur.dep = str(b.dep, 160);
      if (b.comment !== undefined) cur.comment = str(b.comment, 1000);
      if (b.citizen_reply_draft) cur.citizen_reply_draft = str(b.citizen_reply_draft, 700);
      // 2) решение ИИ подтверждено
      if (b.action === "approve") approve(cur, u.name || "dispatcher", all);
      // 3) быстрая смена статуса
      else if (STATUSES.includes(b.status) && b.status !== cur.status) {
        if (b.status === "В работе" && cur.ai_decision_status === "pending_approval") approve(cur, u.name || "dispatcher", all);
        else { cur.status = b.status; if (cur.ai_decision_status === "pending_approval") cur.ai_decision_status = "approved"; cur.citizen_reply = b.citizen_reply ? str(b.citizen_reply, 700) : statusReply(cur, b.status); propagate(cur, all); }
      }
      cur.updated = Date.now();
      await db.setMany(all.filter((x) => x.id === cur.id || x.merged_into === cur.id));
      return res.status(200).json({ report: cur });
    }
    if (req.method === "DELETE") {
      if (q.all) await db.clear();
      else if (id) await db.del(id);
      else return res.status(400).json({ error: "Нужен id" });
      return res.status(200).json({ ok: true });
    }
    res.status(405).json({ error: "Метод не поддерживается" });
  } catch (e) {
    res.status(500).json({ error: "Ошибка: " + e.message });
  }
};
