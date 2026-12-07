const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");

const { pool } = require("../db");
const { sendMail } = require("../mailer");

const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_SESSIONS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_EMAIL_FAILURES = 5;
const MAX_IP_FAILURES = 10;
const RESET_TTL_MS = 60 * 60 * 1000;
const SESSION_COOKIE = "sid";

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

function setSessionCookie(res, token) {
    res.cookie(SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: false,
        maxAge: SESSION_TTL_MS,
        path: "/"
    });
}

function clearSessionCookie(res) {
    res.clearCookie(SESSION_COOKIE, { path: "/" });
}

async function recordLoginAttempt(email, ip, success) {
    await pool.query(
        "INSERT INTO login_attempts (email, ip, success) VALUES ($1, $2, $3)",
        [email, ip, success]
    );
}

async function countRecentFailures(email, ip) {
    const since = new Date(Date.now() - LOGIN_WINDOW_MS);

    const byEmail = await pool.query(
        `SELECT COUNT(*)::int AS count FROM login_attempts
         WHERE success = FALSE AND created_at > $1 AND LOWER(email) = LOWER($2)`,
        [since, email]
    );

    const byIp = await pool.query(
        `SELECT COUNT(*)::int AS count FROM login_attempts
         WHERE success = FALSE AND created_at > $1 AND ip = $2`,
        [since, ip]
    );

    return {
        email: byEmail.rows[0].count,
        ip: byIp.rows[0].count
    };
}

async function createSession(req, res, user) {
    const now = new Date();

    const { rows: activeRows } = await pool.query(
        `SELECT id FROM sessions
         WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
         ORDER BY created_at ASC`,
        [user.id, now]
    );

    const excess = activeRows.length - (MAX_ACTIVE_SESSIONS - 1);

    for (let index = 0; index < excess; index++) {
        await pool.query(
            "UPDATE sessions SET revoked_at = $1 WHERE id = $2",
            [now, activeRows[index].id]
        );
    }

    const token = randomToken();

    await pool.query(
        `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
            user.id,
            sha256(token),
            getClientIp(req),
            String(req.headers["user-agent"] || "").slice(0, 500),
            new Date(Date.now() + SESSION_TTL_MS)
        ]
    );

    setSessionCookie(res, token);
}

async function authRequired(req, res, next) {
    try {
        const token = req.cookies ? req.cookies[SESSION_COOKIE] : null;

        if (!token) {
            return res.status(401).json({ message: "Требуется авторизация." });
        }

        const now = new Date();

        const { rows } = await pool.query(
            `SELECT s.id, s.user_id, s.expires_at, u.email
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = $1 AND s.revoked_at IS NULL`,
            [sha256(token)]
        );

        const session = rows[0];

        if (!session || new Date(session.expires_at) <= now) {
            clearSessionCookie(res);

            return res.status(401).json({
                message: "Сессия истекла. Войдите снова."
            });
        }

        await pool.query(
            "UPDATE sessions SET expires_at = $1 WHERE id = $2",
            [new Date(Date.now() + SESSION_TTL_MS), session.id]
        );

        req.user = { id: session.user_id, email: session.email };
        req.sessionId = session.id;

        next();
    } catch (error) {
        next(error);
    }
}

function createAuthRouter() {
    const router = express.Router();

    router.post("/register", async (req, res) => {
        const { email, password } = req.body || {};

        if (!isValidEmail(email)) {
            return res.status(400).json({ message: "Укажите корректный email." });
        }

        const passwordError = validatePassword(password);

        if (passwordError) {
            return res.status(400).json({ message: passwordError });
        }

        const normalizedEmail = email.trim();
        const passwordHash = await bcrypt.hash(password, 10);

        let user;

        try {
            const { rows } = await pool.query(
                `INSERT INTO users (email, password_hash) VALUES ($1, $2)
                 RETURNING id, email`,
                [normalizedEmail, passwordHash]
            );

            user = rows[0];
        } catch (error) {
            if (error.code === "23505" || /duplicate key/i.test(error.message)) {
                return res.status(409).json({
                    message: "Пользователь с таким email уже зарегистрирован."
                });
            }

            throw error;
        }

        await createSession(req, res, user);

        res.status(201).json({ user });
    });

    router.post("/login", async (req, res) => {
        const { email, password } = req.body || {};

        if (!isValidEmail(email) || typeof password !== "string" || !password) {
            return res.status(400).json({
                message: "Укажите корректный email и пароль."
            });
        }

        const ip = getClientIp(req);
        const failures = await countRecentFailures(email, ip);

        if (
            failures.email >= MAX_EMAIL_FAILURES ||
            failures.ip >= MAX_IP_FAILURES
        ) {
            const retrySeconds = Math.ceil(LOGIN_WINDOW_MS / 1000);

            res.set("Retry-After", String(retrySeconds));

            return res.status(429).json({
                message: `Слишком много неудачных попыток входа. Повторите через ${Math.ceil(retrySeconds / 60)} мин.`
            });
        }

        const { rows } = await pool.query(
            "SELECT id, email, password_hash FROM users WHERE LOWER(email) = LOWER($1)",
            [email]
        );

        const user = rows[0];
        const passwordHash = user ? user.password_hash : DUMMY_HASH;
        const passwordMatches = await bcrypt.compare(password, passwordHash);
        const success = Boolean(user) && passwordMatches;

        await recordLoginAttempt(email, ip, success);

        if (!success) {
            return res.status(401).json({
                message: "Неверный email или пароль."
            });
        }

        await pool.query(
            "DELETE FROM login_attempts WHERE success = FALSE AND LOWER(email) = LOWER($1)",
            [email]
        );

        await createSession(req, res, user);

        res.status(200).json({ user: { id: user.id, email: user.email } });
    });

    router.post("/logout", async (req, res) => {
        const token = req.cookies ? req.cookies[SESSION_COOKIE] : null;

        if (token) {
            await pool.query(
                "UPDATE sessions SET revoked_at = $1 WHERE token_hash = $2 AND revoked_at IS NULL",
                [new Date(), sha256(token)]
            );
        }

        clearSessionCookie(res);

        res.status(200).json({ message: "Вы вышли из системы." });
    });

    router.get("/me", authRequired, (req, res) => {
        res.status(200).json({ user: req.user });
    });

    router.post("/forgot-password", async (req, res) => {
        const { email } = req.body || {};

        if (!isValidEmail(email)) {
            return res.status(400).json({ message: "Укажите корректный email." });
        }

        const { rows } = await pool.query(
            "SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)",
            [email]
        );

        const user = rows[0];

        if (user) {
            await pool.query(
                "UPDATE password_resets SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL",
                [new Date(), user.id]
            );

            const token = randomToken();

            await pool.query(
                `INSERT INTO password_resets (user_id, token_hash, expires_at)
                 VALUES ($1, $2, $3)`,
                [user.id, sha256(token), new Date(Date.now() + RESET_TTL_MS)]
            );

            const clientUrl = process.env.CLIENT_URL || "http://localhost:8080";
            const resetLink = `${clientUrl}/?reset=${token}`;

            await sendMail({
                to: user.email,
                subject: "Восстановление доступа к списку задач",
                text:
                    `Для смены пароля перейдите по ссылке (действует 1 час):\n\n` +
                    `${resetLink}\n\n` +
                    `Если вы не запрашивали восстановление доступа, просто проигнорируйте это письмо.`
            });
        }

        res.status(200).json({
            message: "Если такой пользователь существует, письмо отправлено."
        });
    });

    router.post("/reset-password", async (req, res) => {
        const { token, newPassword } = req.body || {};

        if (typeof token !== "string" || token.length < 32) {
            return res.status(400).json({
                message: "Некорректный код восстановления."
            });
        }

        const passwordError = validatePassword(newPassword);

        if (passwordError) {
            return res.status(400).json({ message: passwordError });
        }

        const now = new Date();

        const { rows } = await pool.query(
            `SELECT pr.id, pr.user_id, u.email
             FROM password_resets pr
             JOIN users u ON u.id = pr.user_id
             WHERE pr.token_hash = $1 AND pr.used_at IS NULL AND pr.expires_at > $2`,
            [sha256(token), now]
        );

        const reset = rows[0];

        if (!reset) {
            return res.status(400).json({
                message: "Ссылка восстановления недействительна или истекла."
            });
        }

        const passwordHash = await bcrypt.hash(newPassword, 10);

        await pool.query(
            "UPDATE users SET password_hash = $1 WHERE id = $2",
            [passwordHash, reset.user_id]
        );

        await pool.query(
            "UPDATE password_resets SET used_at = $1 WHERE id = $2",
            [now, reset.id]
        );

        await pool.query(
            "UPDATE sessions SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL",
            [now, reset.user_id]
        );

        await pool.query(
            "DELETE FROM login_attempts WHERE success = FALSE AND LOWER(email) = LOWER($1)",
            [reset.email]
        );

        res.status(200).json({
            message: "Пароль изменён. Войдите с новым паролем."
        });
    });

    return router;
}

function createSessionsRouter() {
    const router = express.Router();

    router.get("/", authRequired, async (req, res) => {
        const { rows } = await pool.query(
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

    router.delete("/:id", authRequired, async (req, res) => {
        const id = parsePositiveInt(req.params.id);

        if (id === null) {
            return res.status(400).json({ message: "Некорректный id сессии." });
        }

        const { rows } = await pool.query(
            `SELECT id FROM sessions
             WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
            [id, req.user.id]
        );

        if (!rows[0]) {
            return res.status(404).json({ message: "Сессия не найдена." });
        }

        await pool.query(
            "UPDATE sessions SET revoked_at = $1 WHERE id = $2",
            [new Date(), id]
        );

        if (id === req.sessionId) {
            clearSessionCookie(res);
        }

        res.status(200).json({ message: "Сессия завершена.", id });
    });

    router.delete("/", authRequired, async (req, res) => {
        const { rows } = await pool.query(
            `UPDATE sessions SET revoked_at = $1
             WHERE user_id = $2 AND revoked_at IS NULL AND id <> $3
             RETURNING id`,
            [new Date(), req.user.id, req.sessionId]
        );

        res.status(200).json({
            message: "Остальные сессии завершены.",
            revoked: rows.length
        });
    });

    return router;
}

module.exports = {
    createAuthRouter,
    createSessionsRouter,
    authRequired,
    SESSION_COOKIE
};
