const express = require("express");

const { pool: defaultPool } = require("../db");
const { HttpError, methodNotAllowed } = require("../errors");
const { logger } = require("../logger");
const { VALID_ROLES } = require("../tokens");
const { parseTaskId: parsePositiveInt } = require("../validation");

function createUsersRouter({ dbPool = defaultPool } = {}) {
  const router = express.Router();

  router.get("/", async (req, res) => {
    const { rows } = await dbPool.query(
      `SELECT u.id, u.email, u.role, u.created_at,
              COUNT(s.id) FILTER (WHERE s.revoked_at IS NULL AND s.expires_at > now())::int AS active_sessions
       FROM users u
       LEFT JOIN sessions s ON s.user_id = u.id
       GROUP BY u.id
       ORDER BY u.id ASC`
    );

    res.status(200).json(
      rows.map(row => ({
        id: row.id,
        email: row.email,
        role: row.role,
        createdAt: row.created_at,
        activeSessions: row.active_sessions
      }))
    );
  });

  router.all("/", methodNotAllowed(["GET"]));

  router.patch("/:id/role", async (req, res, next) => {
    const targetId = parsePositiveInt(req.params.id);

    if (targetId === null) {
      return next(
        new HttpError(400, "Некорректный id пользователя.", {
          code: "INVALID_ID"
        })
      );
    }

    const { role } = req.body || {};

    if (typeof role !== "string" || !VALID_ROLES.includes(role)) {
      return next(
        new HttpError(
          422,
          `Поле "role" должно быть одним из: ${VALID_ROLES.join(", ")}.`,
          { code: "VALIDATION_ERROR" }
        )
      );
    }

    if (targetId === req.user.id) {
      return next(
        new HttpError(409, "Нельзя изменить роль собственной учётной записи.", {
          code: "SELF_ROLE_CHANGE_FORBIDDEN"
        })
      );
    }

    const { rows: existingRows } = await dbPool.query(
      "SELECT id, email, role FROM users WHERE id = $1",
      [targetId]
    );

    const existing = existingRows[0];

    if (!existing) {
      return next(
        new HttpError(404, `Пользователь с id ${targetId} не найден.`, {
          code: "NOT_FOUND"
        })
      );
    }

    const { rows } = await dbPool.query(
      "UPDATE users SET role = $1 WHERE id = $2 RETURNING id, email, role, created_at",
      [role, targetId]
    );

    logger.info(
      {
        event: "user_role_updated",
        requestId: req.requestId,
        actorId: req.user.id,
        targetUserId: targetId,
        previousRole: existing.role,
        newRole: role
      },
      "Роль пользователя изменена администратором"
    );

    res.status(200).json({
      id: rows[0].id,
      email: rows[0].email,
      role: rows[0].role,
      createdAt: rows[0].created_at
    });
  });

  router.all("/:id/role", methodNotAllowed(["PATCH"]));

  router.delete("/:id/sessions", async (req, res, next) => {
    const targetId = parsePositiveInt(req.params.id);

    if (targetId === null) {
      return next(
        new HttpError(400, "Некорректный id пользователя.", {
          code: "INVALID_ID"
        })
      );
    }

    if (targetId === req.user.id) {
      return next(
        new HttpError(
          409,
          "Для управления собственными сессиями используйте /api/sessions.",
          { code: "CONFLICT" }
        )
      );
    }

    const { rows: userRows } = await dbPool.query(
      "SELECT id FROM users WHERE id = $1",
      [targetId]
    );

    if (!userRows[0]) {
      return next(
        new HttpError(404, `Пользователь с id ${targetId} не найден.`, {
          code: "NOT_FOUND"
        })
      );
    }

    const { rows } = await dbPool.query(
      `UPDATE sessions SET revoked_at = $1
       WHERE user_id = $2 AND revoked_at IS NULL
       RETURNING id`,
      [new Date(), targetId]
    );

    logger.info(
      {
        event: "admin_sessions_revoked",
        requestId: req.requestId,
        actorId: req.user.id,
        targetUserId: targetId,
        revokedCount: rows.length
      },
      "Администратор завершил активные сессии пользователя"
    );

    res.status(200).json({
      message: "Активные сессии пользователя завершены.",
      revoked: rows.length
    });
  });

  router.all("/:id/sessions", methodNotAllowed(["DELETE"]));

  return router;
}

module.exports = { createUsersRouter };
