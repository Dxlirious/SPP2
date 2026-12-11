const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs/promises");

const { pool: defaultPool, mapTask } = require("../db");
const { STATUSES, validateTaskPayload, parseTaskId } = require("../validation");
const { HttpError, methodNotAllowed } = require("../errors");
const { logger } = require("../logger");

const ALLOWED_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
  ".pdf", ".txt", ".csv",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".zip", ".rar", ".7z"
]);

class UnsupportedFileTypeError extends Error {
  constructor(extension) {
    super(`Недопустимый тип файла${extension ? ` (${extension})` : ""}.`);
    this.code = "UNSUPPORTED_FILE_TYPE";
  }
}

function decodeOriginalName(name) {
  const decoded = Buffer.from(name, "latin1").toString("utf8");

  return decoded.includes("\uFFFD") ? name : decoded;
}

function isPrivilegedViewer(role) {
  return role === "admin" || role === "moderator";
}

function createTasksRouter(uploadsPath, { dbPool = defaultPool } = {}) {
  const router = express.Router();

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsPath),
    filename: (req, file, cb) => {
      const extension = path
        .extname(decodeOriginalName(file.originalname))
        .toLowerCase();

      const uniqueName =
        Date.now() +
        "-" +
        Math.round(Math.random() * 1e9) +
        extension;

      cb(null, uniqueName);
    }
  });

  const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      const extension = path
        .extname(decodeOriginalName(file.originalname))
        .toLowerCase();

      if (!ALLOWED_EXTENSIONS.has(extension)) {
        return cb(new UnsupportedFileTypeError(extension));
      }

      cb(null, true);
    }
  });

  async function removeUploadedFile(file) {
    if (!file) {
      return;
    }

    try {
      await fs.unlink(path.join(uploadsPath, file.filename));
    } catch {
    }
  }

  async function findTaskById(id) {
    const { rows } = await dbPool.query(
      `SELECT t.*, u.email AS owner_email
       FROM tasks t
       LEFT JOIN users u ON u.id = t.user_id
       WHERE t.id = $1`,
      [id]
    );

    return rows[0] || null;
  }

  async function handleTaskUpdate(req, res, next, { partial }) {
    const id = parseTaskId(req.params.id);

    if (id === null) {
      await removeUploadedFile(req.file);
      return next(
        new HttpError(400, "Некорректный id задачи.", { code: "INVALID_ID" })
      );
    }

    const existing = await findTaskById(id);

    if (!existing) {
      await removeUploadedFile(req.file);
      return next(
        new HttpError(404, `Задача с id ${id} не найдена.`, { code: "NOT_FOUND" })
      );
    }

    const isOwner = existing.user_id === req.user.id;
    const canEdit = isOwner || isPrivilegedViewer(req.user.role);

    if (!canEdit) {
      await removeUploadedFile(req.file);
      logger.warn(
        {
          event: "task_access_denied",
          requestId: req.requestId,
          userId: req.user.id,
          role: req.user.role,
          taskId: id,
          action: partial ? "patch" : "put"
        },
        "Попытка изменить чужую задачу без прав"
      );

      return next(
        new HttpError(403, "Недостаточно прав для редактирования чужой задачи.", {
          code: "FORBIDDEN"
        })
      );
    }

    const { errors, data } = validateTaskPayload(req.body, { partial });

    if (errors.length > 0) {
      await removeUploadedFile(req.file);
      return next(
        new HttpError(422, "Ошибка валидации данных.", {
          code: "VALIDATION_ERROR",
          errors
        })
      );
    }

    const hasUpdates = Object.keys(data).length > 0 || Boolean(req.file);

    if (!hasUpdates) {
      return next(
        new HttpError(400, "Не передано ни одного поля для обновления.", {
          code: "EMPTY_UPDATE"
        })
      );
    }

    const updates = { ...data };

    if (req.file) {
      updates.fileOriginalName = decodeOriginalName(req.file.originalname);
      updates.fileStoredName = req.file.filename;
    }

    const columnMap = {
      title: "title",
      description: "description",
      status: "status",
      dueDate: "due_date",
      fileOriginalName: "file_original_name",
      fileStoredName: "file_stored_name"
    };

    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [key, value] of Object.entries(updates)) {
      setClauses.push(`${columnMap[key]} = $${paramIndex++}`);
      values.push(value);
    }

    values.push(id);

    const { rows } = await dbPool.query(
      `UPDATE tasks SET ${setClauses.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    if (req.file && existing.file_stored_name) {
      try {
        await fs.unlink(path.join(uploadsPath, existing.file_stored_name));
      } catch {
      }
    }

    const updated = { ...rows[0], owner_email: existing.owner_email };

    logger.info(
      {
        event: "task_updated",
        requestId: req.requestId,
        userId: req.user.id,
        role: req.user.role,
        taskId: id,
        method: req.method
      },
      "Задача обновлена"
    );

    res.status(200).json(mapTask(updated));
  }

  router.get("/", async (req, res, next) => {
    const selectedStatus = req.query.status || "all";

    if (selectedStatus !== "all" && !STATUSES[selectedStatus]) {
      return next(
        new HttpError(400, 'Недопустимое значение параметра "status".', {
          code: "INVALID_QUERY",
          errors: [
            `Параметр "status" должен быть одним из: all, ${Object.keys(STATUSES).join(", ")}.`
          ]
        })
      );
    }

    const seeAll = isPrivilegedViewer(req.user.role);
    let rows;

    if (seeAll) {
      const result =
        selectedStatus === "all"
          ? await dbPool.query(
              `SELECT t.*, u.email AS owner_email
               FROM tasks t
               LEFT JOIN users u ON u.id = t.user_id
               ORDER BY t.created_at DESC, t.id DESC`
            )
          : await dbPool.query(
              `SELECT t.*, u.email AS owner_email
               FROM tasks t
               LEFT JOIN users u ON u.id = t.user_id
               WHERE t.status = $1
               ORDER BY t.created_at DESC, t.id DESC`,
              [selectedStatus]
            );
      rows = result.rows;
    } else {
      const result =
        selectedStatus === "all"
          ? await dbPool.query(
              `SELECT t.*, u.email AS owner_email
               FROM tasks t
               LEFT JOIN users u ON u.id = t.user_id
               WHERE t.user_id = $1
               ORDER BY t.created_at DESC, t.id DESC`,
              [req.user.id]
            )
          : await dbPool.query(
              `SELECT t.*, u.email AS owner_email
               FROM tasks t
               LEFT JOIN users u ON u.id = t.user_id
               WHERE t.user_id = $1 AND t.status = $2
               ORDER BY t.created_at DESC, t.id DESC`,
              [req.user.id, selectedStatus]
            );
      rows = result.rows;
    }

    res.status(200).json(rows.map(mapTask));
  });

  router.post("/", upload.single("attachment"), async (req, res, next) => {
    const { errors, data } = validateTaskPayload(req.body);

    if (errors.length > 0) {
      await removeUploadedFile(req.file);
      return next(
        new HttpError(422, "Ошибка валидации данных.", {
          code: "VALIDATION_ERROR",
          errors
        })
      );
    }

    const { rows } = await dbPool.query(
      `INSERT INTO tasks (user_id, title, description, status, due_date, file_original_name, file_stored_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        req.user.id,
        data.title,
        data.description,
        data.status,
        data.dueDate,
        req.file ? decodeOriginalName(req.file.originalname) : null,
        req.file ? req.file.filename : null
      ]
    );

    const created = { ...rows[0], owner_email: req.user.email };

    logger.info(
      {
        event: "task_created",
        requestId: req.requestId,
        userId: req.user.id,
        role: req.user.role,
        taskId: created.id
      },
      "Создана новая задача"
    );

    res.setHeader("Location", `/api/tasks/${created.id}`);
    res.status(201).json(mapTask(created));
  });

  router.all("/", methodNotAllowed(["GET", "POST"]));

  router.get("/:id", async (req, res, next) => {
    const id = parseTaskId(req.params.id);

    if (id === null) {
      return next(
        new HttpError(400, "Некорректный id задачи.", { code: "INVALID_ID" })
      );
    }

    const row = await findTaskById(id);

    if (!row) {
      return next(
        new HttpError(404, `Задача с id ${id} не найдена.`, { code: "NOT_FOUND" })
      );
    }

    if (row.user_id !== req.user.id && !isPrivilegedViewer(req.user.role)) {
      return next(
        new HttpError(403, "Доступ к чужой задаче запрещён.", {
          code: "FORBIDDEN"
        })
      );
    }

    res.status(200).json(mapTask(row));
  });

  router.put("/:id", upload.single("attachment"), (req, res, next) =>
    handleTaskUpdate(req, res, next, { partial: false })
  );

  router.patch("/:id", upload.single("attachment"), (req, res, next) =>
    handleTaskUpdate(req, res, next, { partial: true })
  );

  router.delete("/:id", async (req, res, next) => {
    const id = parseTaskId(req.params.id);

    if (id === null) {
      return next(
        new HttpError(400, "Некорректный id задачи.", { code: "INVALID_ID" })
      );
    }

    const existing = await findTaskById(id);

    if (!existing) {
      return next(
        new HttpError(404, `Задача с id ${id} не найдена.`, { code: "NOT_FOUND" })
      );
    }

    const isOwner = existing.user_id === req.user.id;
    const canDelete = isOwner || req.user.role === "admin";

    if (!canDelete) {
      logger.warn(
        {
          event: "task_delete_denied",
          requestId: req.requestId,
          userId: req.user.id,
          role: req.user.role,
          taskId: id
        },
        "Попытка удалить чужую задачу без роли admin"
      );

      return next(
        new HttpError(
          403,
          "Удалять чужие задачи может только администратор.",
          { code: "FORBIDDEN" }
        )
      );
    }

    await dbPool.query("DELETE FROM tasks WHERE id = $1", [id]);

    if (existing.file_stored_name) {
      try {
        await fs.unlink(path.join(uploadsPath, existing.file_stored_name));
      } catch {
      }
    }

    logger.info(
      {
        event: "task_deleted",
        requestId: req.requestId,
        userId: req.user.id,
        role: req.user.role,
        taskId: id
      },
      "Задача удалена"
    );

    res.status(200).json({ message: `Задача с id ${id} удалена.`, id });
  });

  router.all("/:id", methodNotAllowed(["GET", "PUT", "PATCH", "DELETE"]));

  return router;
}

module.exports = { createTasksRouter, UnsupportedFileTypeError };
