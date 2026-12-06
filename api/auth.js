// POST /api/auth { iin, password } -> { token, user }. Роль определяется аккаунтом; порталы проверяют роль у себя.
const { USERS, sign, body, cors } = require("./_lib");
module.exports = (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).json({ error: "Метод не поддерживается" });
  const { iin, password } = body(req);
  if (!/^\d{12}$/.test(String(iin || ""))) return res.status(400).json({ error: "ИИН должен состоять ровно из 12 цифр" });
  const u = USERS[iin];
  if (!u || u.pw !== password) return res.status(401).json({ error: "Неверный ИИН или пароль" });
  const user = { iin, role: u.role, name: u.name };
  res.status(200).json({ token: sign(user), user });
};
