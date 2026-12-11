const express = require("express");
const multer = require("multer");
const cookieParser = require("cookie-parser");
const path = require("path");
const fs = require("fs");

const { initDb, pool: defaultPool } = require("./db");
const { STATUSES } = require("./validation");
const { ROLES } = require("./tokens");
const { HttpError, methodNotAllowed, buildErrorBody } = require("./errors");
const { logger, requestLogger } = require("./logger");
const { createTasksRouter } = require("./routes/tasks");
const {
  createAuthRouter,
  createSessionsRouter,
  createAuthMiddleware
} = require("./routes/auth");
const { createUsersRouter } = require("./routes/users");
const { isDevMail, sendMail: defaultSendMail } = require("./mailer");

function createApp(options = {}) {
  const dbPool = options.dbPool || defaultPool;
  const sendMail = options.sendMail || defaultSendMail;
  const appLogger = options.logger || logger;
  const uploadsPath =
    options.uploadsPath ||
    process.env.UPLOADS_PATH ||
    path.join(__dirname, "..", "uploads");

  fs.mkdirSync(uploadsPath, { recursive: true });

  const app = express();
  const { authRequired, requireRole } = createAuthMiddleware(dbPool);

  app.set("trust proxy", true);

  app.use(requestLogger(appLogger));
  app.use(express.json());
  app.use(cookieParser());

  app.use("/uploads", express.static(uploadsPath));

  app.use("/api/auth", createAuthRouter({ dbPool, sendMail }));
  app.use("/api/sessions", createSessionsRouter({ dbPool }));
  app.use("/api/tasks", authRequired, createTasksRouter(uploadsPath, { dbPool }));
  app.use(
    "/api/users",
    authRequired,
    requireRole("admin"),
    createUsersRouter({ dbPool })
  );

  app.get("/api/mail-outbox", async (req, res, next) => {
    if (!isDevMail()) {
      return next(
        new HttpError(404, "Почтовый ящик доступен только в dev-режиме.", {
          code: "NOT_FOUND"
        })
      );
    }

    const { rows } = await dbPool.query(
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

  app.all("/api/mail-outbox", methodNotAllowed(["GET"]));

  app.get("/api/statuses", (req, res) => {
    res.status(200).json(STATUSES);
  });

  app.all("/api/statuses", methodNotAllowed(["GET"]));

  app.get("/api/roles", (req, res) => {
    res.status(200).json(ROLES);
  });

  app.all("/api/roles", methodNotAllowed(["GET"]));

  app.get("/api/health", (req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.all("/api/health", methodNotAllowed(["GET"]));

  app.use((req, res, next) => {
    next(
      new HttpError(404, `Ресурс ${req.method} ${req.originalUrl} не найден.`, {
        code: "NOT_FOUND"
      })
    );
  });

  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) {
      for (const [header, value] of Object.entries(err.headers || {})) {
        res.setHeader(header, value);
      }

      return res.status(err.status).json(
        buildErrorBody(err.status, err.message, {
          code: err.code,
          errors: err.errors,
          requestId: req.requestId
        })
      );
    }

    if (err.code === "UNSUPPORTED_FILE_TYPE") {
      return res.status(415).json(
        buildErrorBody(415, "Неподдерживаемый тип файла.", {
          code: "UNSUPPORTED_MEDIA_TYPE",
          errors: [
            err.message +
              " Допустимые типы: изображения, PDF, TXT, CSV, Office-документы, архивы."
          ],
          requestId: req.requestId
        })
      );
    }

    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json(
          buildErrorBody(413, "Превышен допустимый размер файла.", {
            code: "CONTENT_TOO_LARGE",
            errors: ["Размер файла не должен превышать 5 МБ."],
            requestId: req.requestId
          })
        );
      }

      return res.status(400).json(
        buildErrorBody(400, "Ошибка загрузки файла.", {
          code: "UPLOAD_ERROR",
          errors: [err.message],
          requestId: req.requestId
        })
      );
    }

    if (err.type === "entity.parse.failed") {
      return res.status(400).json(
        buildErrorBody(400, "Некорректный JSON в теле запроса.", {
          code: "INVALID_JSON",
          requestId: req.requestId
        })
      );
    }

    appLogger.error(
      {
        event: "unhandled_error",
        requestId: req.requestId,
        method: req.method,
        url: req.originalUrl,
        userId: req.user ? req.user.id : null,
        err
      },
      "Необработанная ошибка сервера"
    );

    res.status(500).json(
      buildErrorBody(500, "Внутренняя ошибка сервера.", {
        code: "INTERNAL_SERVER_ERROR",
        requestId: req.requestId
      })
    );
  });

  return app;
}

async function start() {
  const PORT = Number(process.env.PORT || 3000);
  const maxAttempts = 15;

  for (let attempt = 1; ; attempt++) {
    try {
      await initDb();
      break;
    } catch (error) {
      if (attempt >= maxAttempts) {
        logger.error(
          { event: "db_connect_failed", attempt, err: error },
          "Не удалось подключиться к базе данных"
        );
        process.exit(1);
      }

      logger.warn(
        { event: "db_connect_retry", attempt, maxAttempts },
        `База данных недоступна (попытка ${attempt}/${maxAttempts}), повтор через 2 с`
      );

      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  const app = createApp();

  app.listen(PORT, () => {
    logger.info(
      { event: "server_started", port: PORT },
      `REST API запущен на порту ${PORT}`
    );
  });
}

if (require.main === module) {
  start();

  process.on("SIGTERM", async () => {
    logger.info({ event: "server_shutdown" }, "Получен сигнал SIGTERM");
    await defaultPool.end();
    process.exit(0);
  });
}

module.exports = { createApp };
