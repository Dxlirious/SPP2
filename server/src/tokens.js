const crypto = require("crypto");

const ROLES = {
  user: "Пользователь",
  moderator: "Модератор",
  admin: "Администратор"
};

const VALID_ROLES = Object.keys(ROLES);

const DEFAULT_SECRET =
  process.env.JWT_SECRET || "spp2-lab3-dev-jwt-secret-change-in-prod";
const DEFAULT_ACCESS_TTL_SEC = Number(
  process.env.ACCESS_TOKEN_TTL_SEC || 15 * 60
);

class TokenError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TokenError";
    this.code = code;
  }
}

function base64UrlEncode(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");

  return buffer
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(input) {
  const padded = input
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(input.length / 4) * 4, "=");

  return Buffer.from(padded, "base64").toString("utf8");
}

function hmacSha256(data, secret) {
  return base64UrlEncode(
    crypto.createHmac("sha256", secret).update(data).digest()
  );
}

function signAccessToken(payload, options = {}) {
  const secret = options.secret || DEFAULT_SECRET;
  const ttlSec = Number(options.ttlSec || DEFAULT_ACCESS_TTL_SEC);
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + ttlSec;

  const header = { alg: "HS256", typ: "JWT" };
  const claims = {
    ...payload,
    iat: nowSec,
    exp,
    jti: crypto.randomBytes(16).toString("hex")
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = hmacSha256(signingInput, secret);

  return {
    token: `${signingInput}.${signature}`,
    expiresIn: ttlSec,
    expiresAt: new Date(exp * 1000).toISOString()
  };
}

function verifyAccessToken(token, options = {}) {
  if (typeof token !== "string" || !token) {
    throw new TokenError("TOKEN_MISSING", "Временный ключ доступа отсутствует.");
  }

  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new TokenError("TOKEN_INVALID", "Некорректный формат временного ключа.");
  }

  const [encodedHeader, encodedPayload, signature] = parts;
  const secret = options.secret || DEFAULT_SECRET;
  const expectedSig = hmacSha256(`${encodedHeader}.${encodedPayload}`, secret);

  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSig);

  if (
    sigBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(sigBuffer, expectedBuffer)
  ) {
    throw new TokenError("TOKEN_INVALID", "Недействительная подпись временного ключа.");
  }

  let header;
  let payload;

  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    throw new TokenError("TOKEN_INVALID", "Не удалось разобрать временный ключ.");
  }

  if (!header || header.alg !== "HS256" || header.typ !== "JWT") {
    throw new TokenError("TOKEN_INVALID", "Неподдерживаемый алгоритм временного ключа.");
  }

  const nowSec = Math.floor(Date.now() / 1000);

  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new TokenError("TOKEN_EXPIRED", "Срок действия временного ключа истёк.");
  }

  return payload;
}

module.exports = {
  ROLES,
  VALID_ROLES,
  DEFAULT_ACCESS_TTL_SEC,
  TokenError,
  signAccessToken,
  verifyAccessToken
};
