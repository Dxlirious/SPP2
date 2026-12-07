const express = require("express");
const multer = require("multer");
const cookieParser = require("cookie-parser");
const path = require("path");
const fs = require("fs");

const { initDb, pool } = require("./db");
const { STATUSES } = require("./validation");
const { createTasksRouter } = require("./routes/tasks");
const {
    createAuthRouter,
    createSessionsRouter,
    authRequired
} = require("./routes/auth");
const { isDevMail } = require("./mailer");

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.set("trust proxy", true);

const uploadsPath = process.env.UPLOADS_PATH || path.join(__dirname, "..", "uploads");
fs.mkdirSync(uploadsPath, { recursive: true });

app.use(express.json());
app.use(cookieParser());

app.use("/uploads", express.static(uploadsPath));

app.use("/api/auth", createAuthRouter());
app.use("/api/sessions", createSessionsRouter());
app.use("/api/tasks", authRequired, createTasksRouter(uploadsPath));

app.get("/api/mail-outbox", async (req, res) => {
    if (!isDevMail()) {
        return res.status(404).json({
            message: "Почтовый ящик доступен только в dev-режиме."
        });
    }

    const { rows } = await pool.query(
        "SELECT id, to_email, subject, body, created_at FROM mail_outbox ORDER BY id DESC LIMIT 20"
    );

    res.status(200).json(
        rows.map(row => ({
            id: row.id,
            to: row.to_email,
            subject: row.subject,
            body: row.body,
            createdAt: row.created_at
        }))
    );
});

app.get("/api/statuses", (req, res) => {
    res.status(200).json(STATUSES);
});

app.all("/api/statuses", (req, res) => {
    res.status(405).json({ message: "Метод не поддерживается." });
});

app.get("/api/health", (req, res) => {
    res.status(200).json({ status: "ok" });
});

app.use((req, res) => {
    res.status(404).json({
        message: `Ресурс ${req.method} ${req.originalUrl} не найден.`
    });
});

app.use((err, req, res, next) => {
    if (err.code === "UNSUPPORTED_FILE_TYPE") {
        return res.status(400).json({
            message: "Ошибка загрузки файла.",
            errors: [
                err.message + " Допустимые типы: изображения, PDF, TXT, CSV, Office-документы, архивы."
            ]
        });
    }

    if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
            return res.status(400).json({
                message: "Ошибка загрузки файла.",
                errors: ["Размер файла не должен превышать 5 МБ."]
            });
        }

        return res.status(400).json({
            message: "Ошибка загрузки файла.",
            errors: [err.message]
        });
    }

    if (err.type === "entity.parse.failed") {
        return res.status(400).json({
            message: "Некорректный JSON в теле запроса."
        });
    }

    console.error(err);

    res.status(500).json({ message: "Внутренняя ошибка сервера." });
});

async function start() {
    const maxAttempts = 15;

    for (let attempt = 1; ; attempt++) {
        try {
            await initDb();
            break;
        } catch (error) {
            if (attempt >= maxAttempts) {
                console.error("Не удалось подключиться к базе данных:", error.message);
                process.exit(1);
            }

            console.log(
                `База данных недоступна (попытка ${attempt}/${maxAttempts}), повтор через 2 с...`
            );

            await new Promise(resolve => setTimeout(resolve, 2000));
        }
    }

    app.listen(PORT, () => {
        console.log(`REST API запущен: http://localhost:${PORT}/api/tasks`);
    });
}

start();

process.on("SIGTERM", async () => {
    await pool.end();
    process.exit(0);
});
