const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const { pool: defaultPool } = require("../db");
const { sendMail: defaultSendMail } = require("../mailer");
const { HttpError, methodNotAllowed } = require("../errors");
const { logger } = require("../logger");
const {
  DEFAULT_ACCESS_TTL_SEC,
  TokenError,
  signAccessToken,
  verifyAccessToken
} = require("../tokens");

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_EMAIL_FAILURES = 5;
const MAX_IP_FAILURES = 10;
const RESET_TTL_MS = 60 * 60 * 1000;
const SESSION_COOKIE = "sid";
const ACCESS_COOKIE = "access_token";

const DUMMY_HASH = bcrypt.hashSync("dummy-password-for-timing", 10);

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

function getClientIp(req) {
  return String(req.ip || "").replace(/^::ffff:/, "");
}

function isValidEmail(value) {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  );
}

function validatePassword(value) {
  if (typeof value !== "string" || value.length < 8) {
    return "Пароль должен содержать не менее 8 символов.";
  }

  if (value.length > 72) {
    return "Пароль не должен превышать 72 символа.";
  }

  if (!/[A-Za-zА-Яа-я]/.test(value) || !/\d/.test(value)) {
    return "Пароль должен содержать хотя бы одну букву и одну цифру.";
  }

  return null;
}

function parsePositiveInt(rawValue) {
  const value = String(rawValue);

  if (!/^\d+$/.test(value)) {
    return null;
  }

  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function setAuthCookies(res, sessionToken, accessToken, accessTtlSec) {
  res.cookie(SESSION_COOKIE, sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: SESSION_TTL_MS,
    path: "/"
  });

  res.cookie(ACCESS_COOKIE, accessToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: accessTtlSec * 1000,
    path: "/"
  });
}

function setAccessCookie(res, accessToken, accessTtlSec) {
  res.cookie(ACCESS_COOKIE, accessToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: false,
    maxAge: accessTtlSec * 1000,
    path: "/"
  });
}

function clearAuthCookies(res) {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.clearCookie(ACCESS_COOKIE, { path: "/" });
}

function extractAccessToken(req) {
  const authHeader = req.headers.authorization;

  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice(7).trim();

    if (bearer) {
      return { token: bearer, source: "bearer" };
    }
  }

  if (req.cookies && req.cookies[ACCESS_COOKIE]) {
    return { token: req.cookies[ACCESS_COOKIE], source: "cookie" };
  }

  return { token: null, source: null };
}

function createAuthMiddleware(dbPool = defaultPool) {
  async function authRequired(req, res, next) {
    try {
      const { token } = extractAccessToken(req);

      if (!token) {
        return next(
          new HttpError(401, "Требуется авторизация по временному ключу.", {
            code: "UNAUTHORIZED",
            headers: { "WWW-Authenticate": 'Bearer realm="api"' }
          })
        );
      }

      let claims;

      try {
        claims = verifyAccessToken(token);
      } catch (err) {
        const message =
          err instanceof TokenError && err.code === "TOKEN_EXPIRED"
            ? "Срок действия временного ключа истёк. Обновите ключ или войдите снова."
            : "Недействительный временный ключ доступа.";

        logger.warn(
          {
            event: "auth_token_rejected",
            requestId: req.requestId,
            reason: err.code || "TOKEN_INVALID",
            ip: getClientIp(req)
          },
          message
        );

        return next(
          new HttpError(401, message, {
            code: err.code || "TOKEN_INVALID",
            headers: {
              "WWW-Authenticate": `Bearer realm="api", error="invalid_token"`
            }
          })
        );
      }

      const now = new Date();
      const { rows } = await dbPool.query(
        `SELECT s.id, s.user_id, s.expires_at, u.email, u.role
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL`,
        [claims.sid, claims.sub]
      );

      const session = rows[0];

      if (!session || new Date(session.expires_at) <= now) {
        clearAuthCookies(res);
        logger.warn(
          {
            event: "auth_session_expired",
            requestId: req.requestId,
            userId: claims.sub,
            sessionId: claims.sid,
            ip: getClientIp(req)
          },
          "Сессия истекла или была отозвана"
        );

        return next(
          new HttpError(401, "Сессия истекла или была завершена. Войдите снова.", {
            code: "SESSION_EXPIRED",
            headers: { "WWW-Authenticate": 'Bearer realm="api"' }
          })
        );
      }

      await dbPool.query(
        "UPDATE sessions SET expires_at = $1 WHERE id = $2",
        [new Date(Date.now() + SESSION_TTL_MS), session.id]
      );

      req.user = {
        id: session.user_id,
        email: session.email,
        role: session.role
      };
      req.sessionId = session.id;
      req.tokenClaims = claims;

      next();
    } catch (error) {
      next(error);
    }
  }

  function requireRole(...allowedRoles) {
    return (req, res, next) => {
      if (!req.user) {
        return next(
          new HttpError(401, "Требуется авторизация.", {
            code: "UNAUTHORIZED",
            headers: { "WWW-Authenticate": 'Bearer realm="api"' }
          })
        );
      }

      if (!allowedRoles.includes(req.user.role)) {
        logger.warn(
          {
            event: "access_denied",
            requestId: req.requestId,
            userId: req.user.id,
            role: req.user.role,
            requiredRoles: allowedRoles,
            method: req.method,
            url: req.originalUrl
          },
          "Недостаточно прав для выполнения операции"
        );

        return next(
          new HttpError(
            403,
            `Доступ запрещён для роли "${req.user.role}". Требуется роль: ${allowedRoles.join(" или ")}.`,
            { code: "FORBIDDEN" }
          )
        );
      }

      next();
    };
  }

  return { authRequired, requireRole };
}

const { authRequired, requireRole } = createAuthMiddleware(defaultPool);

function createAuthRouter({ dbPool = defaultPool, sendMail = defaultSendMail } = {}) {
  const router = express.Router();
  const middleware = createAuthMiddleware(dbPool);

  async function recordLoginAttempt(email, ip, success) {
    await dbPool.query(
      "INSERT INTO login_attempts (email, ip, success) VALUES ($1, $2, $3)",
      [email, ip, success]
    );
  }

  async function countRecentFailures(email, ip) {
    const since = new Date(Date.now() - LOGIN_WINDOW_MS);

    const byEmail = await dbPool.query(
      `SELECT COUNT(*)::int AS count FROM login_attempts
       WHERE success = FALSE AND created_at > $1 AND LOWER(email) = LOWER($2)`,
      [since, email]
    );

    const byIp = await dbPool.query(
      `SELECT COUNT(*)::int AS count FROM login_attempts
       WHERE success = FALSE AND created_at > $1 AND ip = $2`,
      [since, ip]
    );

    return {
      email: byEmail.rows[0].count,
      ip: byIp.rows[0].count
    };
  }

  async function createSessionWithKey(req, res, user) {
    const now = new Date();

    const { rows: activeRows } = await dbPool.query(
      `SELECT id FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY created_at ASC`,
      [user.id, now]
    );

    const excess = activeRows.length - (MAX_ACTIVE_SESSIONS - 1);

    for (let index = 0; index < excess; index++) {
      await dbPool.query(
        "UPDATE sessions SET revoked_at = $1 WHERE id = $2",
        [now, activeRows[index].id]
      );
    }

    const sessionToken = randomToken();

    const { rows } = await dbPool.query(
      `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        user.id,
        sha256(sessionToken),
        getClientIp(req),
        String(req.headers["user-agent"] || "").slice(0, 500),
        new Date(Date.now() + SESSION_TTL_MS)
      ]
    );

    const sessionId = rows[0].id;
    const access = signAccessToken(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        sid: sessionId
      },
      { ttlSec: DEFAULT_ACCESS_TTL_SEC }
    );

    setAuthCookies(res, sessionToken, access.token, access.expiresIn);

    return {
      sessionId,
      accessToken: access.token,
      tokenType: "Bearer",
      expiresIn: access.expiresIn,
      expiresAt: access.expiresAt
    };
  }

  router.post("/register", async (req, res, next) => {
    const { email, password } = req.body || {};

    if (!isValidEmail(email)) {
      return next(
        new HttpError(422, "Укажите корректный email.", {
          code: "VALIDATION_ERROR"
        })
      );
    }

    const passwordError = validatePassword(password);

    if (passwordError) {
      return next(
        new HttpError(422, passwordError, {
          code: "VALIDATION_ERROR"
        })
      );
    }

    const normalizedEmail = email.trim();
    const passwordHash = await bcrypt.hash(password, 10);

    let user;

    try {
      const { rows } = await dbPool.query(
        `INSERT INTO users (email, password_hash, role)
         VALUES ($1, $2, 'user')
         RETURNING id, email, role`,
        [normalizedEmail, passwordHash]
      );

      user = rows[0];
    } catch (error) {
      if (error.code === "23505" || /duplicate key/i.test(error.message)) {
        return next(
          new HttpError(409, "Пользователь с таким email уже зарегистрирован.", {
            code: "EMAIL_CONFLICT"
          })
        );
      }

      throw error;
    }

    const auth = await createSessionWithKey(req, res, user);

    logger.info(
      {
        event: "user_registered",
        requestId: req.requestId,
        userId: user.id,
        role: user.role,
        ip: getClientIp(req)
      },
      "Зарегистрирован новый пользователь"
    );

    res.status(201).json({
      user,
      accessToken: auth.accessToken,
      tokenType: auth.tokenType,
      expiresIn: auth.expiresIn,
      expiresAt: auth.expiresAt
    });
  });

  router.all("/register", methodNotAllowed(["POST"]));

  router.post("/login", async (req, res, next) => {
    const { email, password } = req.body || {};

    if (!isValidEmail(email) || typeof password !== "string" || !password) {
      return next(
        new HttpError(400, "Укажите корректный email и пароль.", {
          code: "BAD_REQUEST"
        })
      );
    }

    const ip = getClientIp(req);
    const failures = await countRecentFailures(email, ip);

    if (
      failures.email >= MAX_EMAIL_FAILURES ||
      failures.ip >= MAX_IP_FAILURES
    ) {
      const retrySeconds = Math.ceil(LOGIN_WINDOW_MS / 1000);

      logger.warn(
        {
          event: "login_rate_limited",
          requestId: req.requestId,
          email,
          ip,
          emailFailures: failures.email,
          ipFailures: failures.ip
        },
        "Превышен лимит неудачных попыток входа"
      );

      return next(
        new HttpError(
          429,
          `Слишком много неудачных попыток входа. Повторите через ${Math.ceil(retrySeconds / 60)} мин.`,
          {
            code: "TOO_MANY_REQUESTS",
            headers: { "Retry-After": String(retrySeconds) }
          }
        )
      );
    }

    const { rows } = await dbPool.query(
      "SELECT id, email, role, password_hash FROM users WHERE LOWER(email) = LOWER($1)",
      [email]
    );

    const user = rows[0];
    const passwordHash = user ? user.password_hash : DUMMY_HASH;
    const passwordMatches = await bcrypt.compare(password, passwordHash);
    const success = Boolean(user) && passwordMatches;

    await recordLoginAttempt(email, ip, success);

    if (!success) {
      logger.warn(
        {
          event: "login_failed",
          requestId: req.requestId,
          email,
          ip
        },
        "Неудачная попытка входа"
      );

      return next(
        new HttpError(401, "Неверный email или пароль.", {
          code: "INVALID_CREDENTIALS",
          headers: { "WWW-Authenticate": 'Bearer realm="api"' }
        })
      );
    }

    await dbPool.query(
      "DELETE FROM login_attempts WHERE success = FALSE AND LOWER(email) = LOWER($1)",
      [email]
    );

    const auth = await createSessionWithKey(req, res, user);

    logger.info(
      {
        event: "login_success",
        requestId: req.requestId,
        userId: user.id,
        role: user.role,
        sessionId: auth.sessionId,
        ip
      },
      "Успешный вход и выдача временного ключа"
    );

    res.status(200).json({
      user: { id: user.id, email: user.email, role: user.role },
      accessToken: auth.accessToken,
      tokenType: auth.tokenType,
      expiresIn: auth.expiresIn,
      expiresAt: auth.expiresAt
    });
  });

  router.all("/login", methodNotAllowed(["POST"]));

  router.post("/refresh", async (req, res, next) => {
    const sessionToken = req.cookies ? req.cookies[SESSION_COOKIE] : null;

    if (!sessionToken) {
      return next(
        new HttpError(401, "Отсутствует активная сессия для обновления ключа.", {
          code: "UNAUTHORIZED",
          headers: { "WWW-Authenticate": 'Bearer realm="api"' }
        })
      );
    }

    const now = new Date();
    const { rows } = await dbPool.query(
      `SELECT s.id, s.user_id, s.expires_at, u.email, u.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL`,
      [sha256(sessionToken)]
    );

    const session = rows[0];

    if (!session || new Date(session.expires_at) <= now) {
      clearAuthCookies(res);
      return next(
        new HttpError(401, "Сессия истекла. Войдите снова.", {
          code: "SESSION_EXPIRED",
          headers: { "WWW-Authenticate": 'Bearer realm="api"' }
        })
      );
    }

    await dbPool.query(
      "UPDATE sessions SET expires_at = $1 WHERE id = $2",
      [new Date(Date.now() + SESSION_TTL_MS), session.id]
    );

    const access = signAccessToken(
      {
        sub: session.user_id,
        email: session.email,
        role: session.role,
        sid: session.id
      },
      { ttlSec: DEFAULT_ACCESS_TTL_SEC }
    );

    setAccessCookie(res, access.token, access.expiresIn);

    logger.info(
      {
        event: "token_refreshed",
        requestId: req.requestId,
        userId: session.user_id,
        role: session.role,
        sessionId: session.id
      },
      "Выдан обновлённый временный ключ доступа"
    );

    res.status(200).json({
      user: { id: session.user_id, email: session.email, role: session.role },
      accessToken: access.token,
      tokenType: "Bearer",
      expiresIn: access.expiresIn,
      expiresAt: access.expiresAt
    });
  });

  router.all("/refresh", methodNotAllowed(["POST"]));

  router.post("/logout", async (req, res) => {
    const sessionToken = req.cookies ? req.cookies[SESSION_COOKIE] : null;
    const { token: accessToken } = extractAccessToken(req);

    if (sessionToken) {
      await dbPool.query(
        "UPDATE sessions SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL",
        [new Date(), sha256(sessionToken)]
      );
    } else if (accessToken) {
      try {
        const claims = verifyAccessToken(accessToken);
        await dbPool.query(
          "UPDATE sessions SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL",
          [new Date(), claims.sid]
        );
      } catch {
      }
    }

    clearAuthCookies(res);

    logger.info(
      { event: "logout", requestId: req.requestId, ip: getClientIp(req) },
      "Пользователь вышел из системы"
    );

    res.status(200).json({ message: "Вы вышли из системы." });
  });

  router.all("/logout", methodNotAllowed(["POST"]));

  router.get("/me", middleware.authRequired, (req, res) => {
    res.status(200).json({
      user: req.user,
      keyExpiresAt: new Date(req.tokenClaims.exp * 1000).toISOString()
    });
  });

  router.all("/me", methodNotAllowed(["GET"]));

  router.post("/forgot-password", async (req, res, next) => {
    const { email } = req.body || {};

    if (!isValidEmail(email)) {
      return next(
        new HttpError(422, "Укажите корректный email.", {
          code: "VALIDATION_ERROR"
        })
      );
    }

    const { rows } = await dbPool.query(
      "SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)",
      [email]
    );

    const user = rows[0];

    if (user) {
      await dbPool.query(
        "UPDATE password_resets SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL",
        [new Date(), user.id]
      );

      const token = randomToken();

      await dbPool.query(
        `INSERT INTO password_resets (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [user.id, sha256(token), new Date(Date.now() + RESET_TTL_MS)]
      );

      const clientUrl = process.env.CLIENT_URL || "http://localhost:8080";
      const resetLink = `${clientUrl}/?reset=${token}`;

      await sendMail(
        {
          to: user.email,
          subject: "Восстановление доступа к списку задач",
          text:
            `Для смены пароля перейдите по ссылке (действует 1 час):\n\n` +
            `${resetLink}\n\n` +
            `Если вы не запрашивали восстановление доступа, просто проигнорируйте это письмо.`
        },
        dbPool
      );

      logger.info(
        {
          event: "password_reset_requested",
          requestId: req.requestId,
          userId: user.id
        },
        "Создана ссылка для восстановления пароля"
      );
    }

    res.status(200).json({
      message: "Если такой пользователь существует, письмо отправлено."
    });
  });

  router.all("/forgot-password", methodNotAllowed(["POST"]));

  router.post("/reset-password", async (req, res, next) => {
    const { token, newPassword } = req.body || {};

    if (typeof token !== "string" || token.length < 32) {
      return next(
        new HttpError(400, "Некорректный код восстановления.", {
          code: "INVALID_RESET_TOKEN"
        })
      );
    }

    const passwordError = validatePassword(newPassword);

    if (passwordError) {
      return next(
        new HttpError(422, passwordError, {
          code: "VALIDATION_ERROR"
        })
      );
    }

    const now = new Date();

    const { rows } = await dbPool.query(
      `SELECT pr.id, pr.user_id, u.email
       FROM password_resets pr
       JOIN users u ON u.id = pr.user_id
       WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > $2`,
      [sha256(token), now]
    );

    const reset = rows[0];

    if (!reset) {
      return next(
        new HttpError(400, "Ссылка восстановления недействительна или истекла.", {
          code: "INVALID_RESET_TOKEN"
        })
      );
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    await dbPool.query(
      "UPDATE users SET password_hash = $1 WHERE id = $2",
      [passwordHash, reset.user_id]
    );

    await dbPool.query(
      "UPDATE password_resets SET used_at = $1 WHERE id = $2",
      [now, reset.id]
    );

    await dbPool.query(
      "UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL",
      [now, reset.user_id]
    );

    await dbPool.query(
      "DELETE FROM login_attempts WHERE success = FALSE AND LOWER(email) = LOWER($1)",
      [reset.email]
    );

    logger.info(
      {
        event: "password_reset_completed",
        requestId: req.requestId,
        userId: reset.user_id
      },
      "Пароль успешно изменён, все активные сессии завершены"
    );

    res.status(200).json({
      message: "Пароль изменён. Войдите с новым паролем."
    });
  });

  router.all("/reset-password", methodNotAllowed(["POST"]));

  return router;
}

function createSessionsRouter({ dbPool = defaultPool } = {}) {
  const router = express.Router();
  const middleware = createAuthMiddleware(dbPool);

  router.get("/", middleware.authRequired, async (req, res) => {
    const { rows } = await dbPool.query(
      `SELECT id, ip, user_agent, created_at, expires_at FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY created_at DESC`,
      [req.user.id, new Date()]
    );

    res.status(200).json(
      rows.map(session => ({
        id: session.id,
        ip: session.ip,
        userAgent: session.user_agent,
        createdAt: session.created_at,
        expiresAt: session.expires_at,
        current: session.id === req.sessionId
      }))
    );
  });

  router.delete("/", middleware.authRequired, async (req, res) => {
    const { rows } = await dbPool.query(
      `UPDATE sessions SET revoked_at = $1
       WHERE user_id = $2 AND revoked_at IS NULL AND id <> $3
       RETURNING id`,
      [new Date(), req.user.id, req.sessionId]
    );

    logger.info(
      {
        event: "other_sessions_revoked",
        requestId: req.requestId,
        userId: req.user.id,
        revokedCount: rows.length
      },
      "Завершены остальные активные сессии пользователя"
    );

    res.status(200).json({
      message: "Остальные сессии завершены.",
      revoked: rows.length
    });
  });

  router.all("/", methodNotAllowed(["GET", "DELETE"]));

  router.delete("/:id", middleware.authRequired, async (req, res, next) => {
    const id = parsePositiveInt(req.params.id);

    if (id === null) {
      return next(
        new HttpError(400, "Некорректный id сессии.", {
          code: "INVALID_ID"
        })
      );
    }

    const { rows } = await dbPool.query(
      `SELECT id FROM sessions
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [id, req.user.id]
    );

    if (!rows[0]) {
      return next(
        new HttpError(404, "Сессия не найдена.", { code: "NOT_FOUND" })
      );
    }

    await dbPool.query(
      "UPDATE sessions SET revoked_at = $1 WHERE id = $2",
      [new Date(), id]
    );

    if (id === req.sessionId) {
      clearAuthCookies(res);
    }

    logger.info(
      {
        event: "session_revoked",
        requestId: req.requestId,
        userId: req.user.id,
        sessionId: id
      },
      "Сессия завершена"
    );

    res.status(200).json({ message: "Сессия завершена.", id });
  });

  router.all("/:id", methodNotAllowed(["DELETE"]));

  return router;
}

module.exports = {
  createAuthRouter,
  createSessionsRouter,
  createAuthMiddleware,
  authRequired,
  requireRole,
  SESSION_COOKIE,
  ACCESS_COOKIE
};
