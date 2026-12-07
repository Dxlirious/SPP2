const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs/promises");

const { pool, mapTask } = require("../db");
const { STATUSES, validateTaskPayload, parseTaskId } = require("../validation");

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

function createTasksRouter(uploadsPath) {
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

    async function findTaskById(id, userId) {
        const { rows } = await pool.query(
            "SELECT * FROM tasks WHERE id = $1 AND user_id = $2",
            [id, userId]
        );

        return rows[0] || null;
    }

    router.get("/", async (req, res) => {
        const selectedStatus = req.query.status || "all";

        if (selectedStatus !== "all" && !STATUSES[selectedStatus]) {
            return res.status(400).json({
                message: "Недопустимое значение параметра \"status\".",
                errors: [
                    `Параметр "status" должен быть одним из: all, ${Object.keys(STATUSES).join(", ")}.`
                ]
            });
        }

        const { rows } =
            selectedStatus === "all"
                ? await pool.query(
                    "SELECT * FROM tasks WHERE user_id = $1 ORDER BY created_at DESC, id DESC",
                    [req.user.id]
                )
                : await pool.query(
                    "SELECT * FROM tasks WHERE user_id = $1 AND status = $2 ORDER BY created_at DESC, id DESC",
                    [req.user.id, selectedStatus]
                );

        res.status(200).json(rows.map(mapTask));
    });

    router.get("/:id", async (req, res) => {
        const id = parseTaskId(req.params.id);

        if (id === null) {
            return res.status(400).json({ message: "Некорректный id задачи." });
        }

        const row = await findTaskById(id, req.user.id);

        if (!row) {
            return res.status(404).json({ message: `Задача с id ${id} не найдена.` });
        }

        res.status(200).json(mapTask(row));
    });

    router.post("/", upload.single("attachment"), async (req, res) => {
        const { errors, data } = validateTaskPayload(req.body);

        if (errors.length > 0) {
            await removeUploadedFile(req.file);

            return res.status(400).json({
                message: "Ошибка валидации данных.",
                errors
            });
        }

        const { rows } = await pool.query(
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

        res.status(201).json(mapTask(rows[0]));
    });

    router.put("/:id", upload.single("attachment"), async (req, res) => {
        const id = parseTaskId(req.params.id);

        if (id === null) {
            await removeUploadedFile(req.file);

            return res.status(400).json({ message: "Некорректный id задачи." });
        }

        const existing = await findTaskById(id, req.user.id);

        if (!existing) {
            await removeUploadedFile(req.file);

            return res.status(404).json({ message: `Задача с id ${id} не найдена.` });
        }

        const { errors, data } = validateTaskPayload(req.body, { partial: true });

        if (errors.length > 0) {
            await removeUploadedFile(req.file);

            return res.status(400).json({
                message: "Ошибка валидации данных.",
                errors
            });
        }

        const hasUpdates = Object.keys(data).length > 0 || req.file;

        if (!hasUpdates) {
            return res.status(400).json({
                message: "Не передано ни одного поля для обновления."
            });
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

        const { rows } = await pool.query(
            `UPDATE tasks SET ${setClauses.join(", ")} WHERE id = $${paramIndex} RETURNING *`,
            values
        );

        if (req.file && existing.file_stored_name) {
            try {
                await fs.unlink(path.join(uploadsPath, existing.file_stored_name));
            } catch {

            }
        }

        res.status(200).json(mapTask(rows[0]));
    });

    router.delete("/:id", async (req, res) => {
        const id = parseTaskId(req.params.id);

        if (id === null) {
            return res.status(400).json({ message: "Некорректный id задачи." });
        }

        const existing = await findTaskById(id, req.user.id);

        if (!existing) {
            return res.status(404).json({ message: `Задача с id ${id} не найдена.` });
        }

        await pool.query("DELETE FROM tasks WHERE id = $1", [id]);

        if (existing.file_stored_name) {
            try {
                await fs.unlink(path.join(uploadsPath, existing.file_stored_name));
            } catch {

            }
        }

        res.status(200).json({ message: `Задача с id ${id} удалена.`, id });
    });

    return router;
}

module.exports = { createTasksRouter };
