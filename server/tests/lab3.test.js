const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const fs = require("fs");

const {
  ROLES,
  signAccessToken,
  verifyAccessToken
} = require("../src/tokens");
const { createLogger } = require("../src/logger");
const { validateTaskPayload, parseTaskId } = require("../src/validation");
const { createApp } = require("../src/index");

describe("Пункт 1: временные ключи (JWT) и роли", () => {
  test("выдаёт и проверяет подписанный JWT с ролью и сроком действия", () => {
    assert.ok(Object.keys(ROLES).length >= 3);

    const { token, expiresIn } = signAccessToken({
      sub: 42,
      email: "moderator@example.com",
      role: "moderator",
      sid: 7
    });

    assert.equal(token.split(".").length, 3);
    assert.ok(expiresIn > 0);

    const claims = verifyAccessToken(token);
    assert.equal(claims.sub, 42);
    assert.equal(claims.role, "moderator");
    assert.equal(claims.sid, 7);
    assert.ok(claims.exp > claims.iat);
  });

  test("отклоняет подделанный токен", () => {
    const { token } = signAccessToken({ sub: 1, role: "user", sid: 1 });
    const [header, payload, signature] = token.split(".");
    const tampered = `${header}.${payload}a.${signature}`;

    assert.throws(
      () => verifyAccessToken(tampered),
      err => err.code === "TOKEN_INVALID"
    );
  });

  test("отклоняет просроченный временный ключ", () => {
    const { token } = signAccessToken(
      { sub: 1, role: "user", sid: 1 },
      { ttlSec: -10 }
    );

    assert.throws(
      () => verifyAccessToken(token),
      err => err.code === "TOKEN_EXPIRED"
    );
  });
});

describe("Пункт 4: структурированное JSON-логирование", () => {
  test("пишет валидный JSON и маскирует чувствительные данные", () => {
    const out = [];
    const errOut = [];
    const testLogger = createLogger({
      level: "info",
      stdout: { write: line => out.push(line) },
      stderr: { write: line => errOut.push(line) }
    });

    testLogger.debug({ event: "ignored" }, "Не должно попасть в лог");
    assert.equal(out.length, 0);

    testLogger.info(
      {
        event: "login_attempt",
        email: "user@example.com",
        password: "secretPassword123",
        headers: { authorization: "Bearer super-secret-jwt" }
      },
      "Попытка входа"
    );

    assert.equal(out.length, 1);
    const parsed = JSON.parse(out[0]);
    assert.equal(parsed.level, "info");
    assert.equal(parsed.event, "login_attempt");
    assert.equal(parsed.password, "[REDACTED]");
    assert.equal(parsed.headers.authorization, "[REDACTED]");
    assert.ok(parsed.timestamp);

    testLogger.error({ event: "boom", err: new Error("DB down") }, "Ошибка");
    assert.equal(errOut.length, 1);
    const parsedErr = JSON.parse(errOut[0]);
    assert.equal(parsedErr.level, "error");
    assert.equal(parsedErr.err.message, "DB down");
  });
});

describe("Валидация задач", () => {
  test("поддерживает полное (PUT) и частичное (PATCH) обновление", () => {
    const fullMissing = validateTaskPayload({ status: "done" }, { partial: false });
    assert.ok(fullMissing.errors.length > 0);

    const partialOk = validateTaskPayload({ status: "done" }, { partial: true });
    assert.equal(partialOk.errors.length, 0);
    assert.deepEqual(partialOk.data, { status: "done" });

    assert.equal(parseTaskId("15"), 15);
    assert.equal(parseTaskId("abc"), null);
  });
});

describe("Пункты 1 и 2: HTTP-семантика, ошибки и разграничение 3 ролей", () => {
  function createMockPool() {
    const users = [
      { id: 1, email: "admin@example.com", role: "admin", created_at: "2026-01-01T00:00:00Z" },
      { id: 2, email: "moderator@example.com", role: "moderator", created_at: "2026-01-01T00:00:00Z" },
      { id: 3, email: "user@example.com", role: "user", created_at: "2026-01-01T00:00:00Z" }
    ];
    const sessions = [
      { id: 101, user_id: 1, revoked_at: null, expires_at: new Date(Date.now() + 600000).toISOString() },
      { id: 102, user_id: 2, revoked_at: null, expires_at: new Date(Date.now() + 600000).toISOString() },
      { id: 103, user_id: 3, revoked_at: null, expires_at: new Date(Date.now() + 600000).toISOString() }
    ];
    const tasks = [
      {
        id: 10,
        user_id: 3,
        owner_email: "user@example.com",
        title: "Задача пользователя",
        description: "Описание",
        status: "new",
        due_date: "2026-12-31",
        file_original_name: null,
        file_stored_name: null,
        created_at: "2026-01-01T00:00:00Z"
      }
    ];

    return {
      async query(sql, params = []) {
        if (sql.includes("FROM sessions s") && sql.includes("WHERE s.id = $1")) {
          const [sid, uid] = params;
          const s = sessions.find(x => x.id === sid && x.user_id === uid && !x.revoked_at);
          if (!s) return { rows: [] };
          const u = users.find(x => x.id === s.user_id);
          return { rows: [{ ...s, email: u.email, role: u.role }] };
        }
        if (sql.startsWith("UPDATE sessions SET expires_at")) {
          return { rows: [] };
        }
        if (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) {
          const task = tasks.find(t => t.id === params[0]);
          return { rows: task ? [task] : [] };
        }
        if (sql.includes("FROM tasks t") && sql.includes("WHERE t.user_id = $1")) {
          return { rows: tasks.filter(t => t.user_id === params[0]) };
        }
        if (sql.includes("FROM tasks t") && sql.includes("ORDER BY t.created_at")) {
          return { rows: tasks };
        }
        if (sql.startsWith("UPDATE tasks SET")) {
          const id = params[params.length - 1];
          const task = tasks.find(t => t.id === id);
          task.status = params[0];
          return { rows: [task] };
        }
        if (sql.startsWith("DELETE FROM tasks WHERE id = $1")) {
          const idx = tasks.findIndex(t => t.id === params[0]);
          if (idx >= 0) tasks.splice(idx, 1);
          return { rows: [] };
        }
        if (sql.includes("FROM users u") && sql.includes("GROUP BY u.id")) {
          return { rows: users.map(u => ({ ...u, active_sessions: 1 })) };
        }
        if (sql.startsWith("SELECT id, email, role FROM users WHERE id = $1")) {
          const u = users.find(x => x.id === params[0]);
          return { rows: u ? [u] : [] };
        }
        if (sql.startsWith("UPDATE users SET role = $1 WHERE id = $2")) {
          const u = users.find(x => x.id === params[1]);
          u.role = params[0];
          return { rows: [u] };
        }
        return { rows: [] };
      }
    };
  }

  test("проверяет 401, 403, 404, 405+Allow, 415, 422 и роли user/moderator/admin", async () => {
    const tmpUploads = fs.mkdtempSync(path.join(os.tmpdir(), "spp2-uploads-"));
    const silentLogger = createLogger({
      level: "error",
      stdout: { write: () => {} },
      stderr: { write: () => {} }
    });
    const app = createApp({
      dbPool: createMockPool(),
      uploadsPath: tmpUploads,
      logger: silentLogger
    });

    const server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const adminToken = signAccessToken({ sub: 1, email: "admin@example.com", role: "admin", sid: 101 }).token;
    const modToken = signAccessToken({ sub: 2, email: "moderator@example.com", role: "moderator", sid: 102 }).token;
    const userToken = signAccessToken({ sub: 3, email: "user@example.com", role: "user", sid: 103 }).token;

    try {
      const unauth = await fetch(`${baseUrl}/api/tasks`);
      assert.equal(unauth.status, 401);
      assert.ok(unauth.headers.get("www-authenticate"));
      assert.ok(unauth.headers.get("x-request-id"));

      const badMethod = await fetch(`${baseUrl}/api/statuses`, { method: "DELETE" });
      assert.equal(badMethod.status, 405);
      assert.equal(badMethod.headers.get("allow"), "GET");

      const notFound = await fetch(`${baseUrl}/api/unknown-route`);
      assert.equal(notFound.status, 404);

      const badJson = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken-json"
      });
      assert.equal(badJson.status, 400);

      const userToAdmin = await fetch(`${baseUrl}/api/users`, {
        headers: { Authorization: `Bearer ${userToken}` }
      });
      assert.equal(userToAdmin.status, 403);

      const modToAdmin = await fetch(`${baseUrl}/api/users`, {
        headers: { Authorization: `Bearer ${modToken}` }
      });
      assert.equal(modToAdmin.status, 403);

      const adminUsers = await fetch(`${baseUrl}/api/users`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(adminUsers.status, 200);
      const usersBody = await adminUsers.json();
      assert.equal(usersBody.length, 3);

      const modPatch = await fetch(`${baseUrl}/api/tasks/10`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${modToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ status: "in-progress" })
      });
      assert.equal(modPatch.status, 200);

      const modDelete = await fetch(`${baseUrl}/api/tasks/10`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${modToken}` }
      });
      assert.equal(modDelete.status, 403);

      const invalidTask = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ title: "" })
      });
      assert.equal(invalidTask.status, 422);

      const badFileForm = new FormData();
      badFileForm.append("title", "Тест файла");
      badFileForm.append("attachment", new Blob(["#!/bin/sh"], { type: "text/plain" }), "script.exe");
      const unsupportedFile = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { Authorization: `Bearer ${userToken}` },
        body: badFileForm
      });
      assert.equal(unsupportedFile.status, 415);

      const adminDelete = await fetch(`${baseUrl}/api/tasks/10`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(adminDelete.status, 200);
    } finally {
      server.close();
      fs.rmSync(tmpUploads, { recursive: true, force: true });
    }
  });
});
