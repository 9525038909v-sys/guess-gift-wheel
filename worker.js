
async function verifyTelegram(initData, botToken) {
  if (!initData) throw new Error("Telegram initData is missing");
if (!botToken) throw new Error("BOT_TOKEN is missing");

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) throw new Error("Invalid Telegram data");

  params.delete("hash");
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const secret = await crypto.subtle.sign(
    "HMAC", keyMaterial, encoder.encode(botToken)
  );
  const hmacKey = await crypto.subtle.importKey(
    "raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC", hmacKey, encoder.encode(checkString)
  );
  const expected = [...new Uint8Array(signature)]
    .map(b => b.toString(16).padStart(2, "0")).join("");

  if (expected !== hash) throw new Error("Telegram verification failed");

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > 86400) {
    throw new Error("Telegram session expired");
  }

  const user = JSON.parse(params.get("user") || "{}");
  if (!user.id) throw new Error("Telegram user not found");
  return String(user.id);
}

function json(data, status = 200) {
  return Response.json(data, { status });
}

function drawPrize() {
   const prizes = [
  { type: "discount", value: "3%", weight: 30 },
  { type: "discount", value: "5%", weight: 27 },
  { type: "discount", value: "7%", weight: 7 },
  { type: "gift", value: "gift", weight: 30 },
  { type: "discount", value: "10%", weight: 5 },
  { type: "discount", value: "15%", weight: 1 }
];

  let number = crypto.getRandomValues(new Uint32Array(1))[0] % 100;
  for (const prize of prizes) {
    number -= prize.weight;
    if (number < 0) return prize;
  }
  return prizes[0];
}

function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map(b => b.toString(16).padStart(2, "0"))
    .join("").toUpperCase();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
  try {
    await env.DB.prepare("SELECT 1").first();
    return json({
      status: "ok",
      database: "connected",
      botToken: env.BOT_TOKEN ? "present" : "missing"
    });
  } catch {
    return json({ status: "error" }, 500);
  }
}

    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "POST") {
        return json({ error: "POST required" }, 405);
      }

      try {
        const body = await request.json();
        const telegramId = await verifyTelegram(body.initData, env.BOT_TOKEN);
if (url.pathname === "/api/state") {
  const user = await env.DB.prepare(
    "SELECT spins_used FROM users WHERE telegram_id = ?"
  ).bind(telegramId).first();

  const history = await env.DB.prepare(
    "SELECT id, spin_number, prize_type, prize_value FROM spins WHERE telegram_id = ? ORDER BY spin_number"
  ).bind(telegramId).all();

  const claim = await env.DB.prepare(
    "SELECT promo_code, spin_id, prize_type, prize_value, expires_at FROM claims WHERE telegram_id = ?"
  ).bind(telegramId).first();

  return json({
    success: true,
    spinsUsed: user?.spins_used || 0,
    spins: history.results || [],
    claim: claim || null
  });
}
        if (url.pathname === "/api/spin") {
          const prize = drawPrize();

          const results = await env.DB.batch([
            env.DB.prepare(
              "INSERT OR IGNORE INTO users (telegram_id) VALUES (?)"
            ).bind(telegramId),

            env.DB.prepare(
              "UPDATE users SET spins_used = spins_used + 1 WHERE telegram_id = ? AND spins_used < 2"
            ).bind(telegramId),

            env.DB.prepare(`
              INSERT INTO spins (telegram_id, spin_number, prize_type, prize_value)
              SELECT telegram_id, spins_used, ?, ?
              FROM users
              WHERE telegram_id = ?
                AND spins_used > 0
                AND NOT EXISTS (
                  SELECT 1 FROM spins
                  WHERE spins.telegram_id = users.telegram_id
                    AND spins.spin_number = users.spins_used
                )
            `).bind(prize.type, prize.value, telegramId)
          ]);

          if (!results[2].meta.changes) {
            return json({ error: "No spins remaining" }, 403);
          }

          const spin = await env.DB.prepare(
            "SELECT id, spin_number, prize_type, prize_value FROM spins WHERE telegram_id = ? ORDER BY spin_number DESC LIMIT 1"
          ).bind(telegramId).first();

          return json({ success: true, spin });
        }

        if (url.pathname === "/api/choose") {
          const spinId = Number(body.spinId);
          if (!Number.isInteger(spinId)) {
            return json({ error: "Invalid prize" }, 400);
          }

          const count = await env.DB.prepare(
            "SELECT COUNT(*) AS total FROM spins WHERE telegram_id = ?"
          ).bind(telegramId).first();

          if (count.total !== 2) {
            return json({ error: "Complete both spins first" }, 403);
          }

          const existing = await env.DB.prepare(
            "SELECT id FROM claims WHERE telegram_id = ?"
          ).bind(telegramId).first();

          if (existing) return json({ error: "Prize already selected" }, 409);

          const spin = await env.DB.prepare(
            "SELECT id, prize_type, prize_value FROM spins WHERE id = ? AND telegram_id = ?"
          ).bind(spinId, telegramId).first();

          if (!spin) return json({ error: "Prize not found" }, 404);

          const code = makeCode();

          await env.DB.prepare(`
            INSERT INTO claims
              (promo_code, telegram_id, spin_id, prize_type, prize_value, expires_at)
            VALUES (?, ?, ?, ?, ?, '2027-01-10 23:59:59')
          `).bind(code, telegramId, spin.id, spin.prize_type, spin.prize_value).run();

          return json({
            success: true,
            code,
            prizeType: spin.prize_type,
            prizeValue: spin.prize_value,
            expiresAt: "2027-01-10 23:59:59"
          });
        }

        return json({ error: "Unknown API endpoint" }, 404);
      } catch (error) {
        return json({ error: error.message || "Request failed" }, 400);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
