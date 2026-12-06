// POST /api/telegram — вебхук бота @Citizenreport_Bot.
// Env: TELEGRAM_BOT_TOKEN (от @BotFather), WEBAPP_URL (https://<проект>.vercel.app),
//      TELEGRAM_WEBHOOK_SECRET (необязательно, но рекомендуется), TELEGRAM_BOT_USERNAME (необязательно).
// GET /api/telegram — проверка настроек (без раскрытия значений).
const crypto = require("crypto");
const { body } = require("./_lib");

const BOT = () => process.env.TELEGRAM_BOT_TOKEN || "";
const WEBAPP = () => String(process.env.WEBAPP_URL || "").trim().replace(/\/+$/, "");
const USERNAME = () => String(process.env.TELEGRAM_BOT_USERNAME || "Citizenreport_Bot").replace(/^@/, "");

async function tg(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${BOT()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(`${method}: ${j.description || "HTTP " + r.status}`);
  return j.result;
}

function same(a, b) {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const isStart = (t) => /^\/start(@\w+)?(\s|$)/i.test(t) || ["старт", "start", "начать", "бастау"].includes(t.toLowerCase().replace(/[\s!.]+$/g, ""));
const isHelp = (t) => /^\/help(@\w+)?(\s|$)/i.test(t);

function welcome(name) {
  const hi = name ? `Здравствуйте, ${name}!` : "Здравствуйте!";
  return (
    `${hi} 👋\n\n` +
    "Это CitizenReport — сервис обращений жителей Кызылорды.\n" +
    "Через Mini App можно за минуту сообщить о проблеме: яма на дороге, не горит фонарь, прорыв трубы, мусор. " +
    "Отметьте точку на карте и приложите фото — система сама оценит срочность и передаст обращение в нужную службу.\n\n" +
    "⚠️ Вход привязан к ИИН. За заведомо ложные обращения предусмотрена ответственность.\n\n" +
    "Сәлеметсіз бе! Қала мәселесін хабарлау үшін төмендегі түймені басыңыз."
  );
}

async function handle(update) {
  const msg = update && (update.message || update.edited_message);
  if (!msg || !msg.chat || typeof msg.text !== "string") return;
  const chatId = msg.chat.id, text = msg.text.trim(), url = WEBAPP();
  const name = msg.from && msg.from.first_name ? String(msg.from.first_name).slice(0, 60) : "";

  if (!/^https:\/\//i.test(url)) {
    console.error("TELEGRAM_CONFIG: WEBAPP_URL не задан или не https");
    await tg("sendMessage", { chat_id: chatId, text: "Сервис временно не настроен. Попробуйте позже." });
    return;
  }
  // Кнопки web_app работают только в личном чате с ботом
  if (msg.chat.type !== "private") {
    await tg("sendMessage", { chat_id: chatId, text: `Откройте бота в личных сообщениях: https://t.me/${USERNAME()}` });
    return;
  }

  const markup = { inline_keyboard: [[{ text: "Открыть CitizenReport", web_app: { url } }]] };
  if (isStart(text)) {
    await tg("sendMessage", { chat_id: chatId, text: welcome(name), reply_markup: markup });
    // Кнопка меню рядом с полем ввода — необязательная, ошибки не критичны
    try {
      await tg("setChatMenuButton", { chat_id: chatId, menu_button: { type: "web_app", text: "Обращение", web_app: { url } } });
    } catch (e) {
      console.error("TELEGRAM_MENU:", e.message);
    }
    return;
  }
  await tg("sendMessage", {
    chat_id: chatId,
    text: isHelp(text)
      ? "Нажмите кнопку ниже, чтобы подать обращение или посмотреть статус своих заявок. Команда /start покажет приветствие."
      : "Чтобы подать обращение, нажмите кнопку ниже или отправьте /start.",
    reply_markup: markup
  });
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, token: !!BOT(), webapp_https: /^https:\/\//i.test(WEBAPP()), secret: !!process.env.TELEGRAM_WEBHOOK_SECRET });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Метод не поддерживается" });

  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret && !same(req.headers["x-telegram-bot-api-secret-token"], secret)) {
    return res.status(401).json({ error: "forbidden" });
  }
  if (!BOT()) {
    console.error("TELEGRAM_CONFIG: нет TELEGRAM_BOT_TOKEN");
    return res.status(200).json({ ok: false });
  }
  try {
    await handle(body(req));
  } catch (e) {
    console.error("TELEGRAM_ERROR:", e.message); // всегда отвечаем 200, чтобы Telegram не повторял апдейт
  }
  res.status(200).json({ ok: true });
};
