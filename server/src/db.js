const { Pool, types } = require("pg");
const bcrypt = require("bcryptjs");

const { logger } = require("./logger");

types.setTypeParser(1082, value => value);

const pool = new Pool({
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || "tasks",
  user: process.env.PGUSER || "tasks",
  password: process.env.PGPASSWORD || "tasks_pass"
});

const SEED_USERS = [
  {
    email: "romusan1+admin@yandex.by",
    password: "admin12345",
    role: "admin",
    demoTask: {
      title: "Проверить роли и права пользователей",
      description: "Административная задача для проверки полного доступа (роль admin).",
      status: "in-progress",
      dueDate: "2026-12-31"
    }
  },
  {
    email: "romusan1+moderator@yandex.by",
    password: "moderator12345",
    role: "moderator",
    demoTask: {
      title: "Проверить статусы пользовательских задач",
      description: "Задача модератора: просмотр и редактирование всех задач, без удаления чужих.",
      status: "new",
      dueDate: "2026-12-31"
    }
  },
  {
    email: "romusan1@yandex.by",
    password: "demo12345",
    role: "user",
    demoTask: null
  },
  {
    email: "romusan1+test@yandex.by",
    password: "test12345",
    role: "user",
    demoTask: {
      title: "Проверить вторую учётную запись",
      description: "Демонстрационная задача обычного пользователя (роль user).",
      status: "new",
      dueDate: "2026-12-31"
    }
  }
];

async function initDb() {
  const client = await pool.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL DEFAULT 'user'
          CHECK (role IN ('user', 'moderator', 'admin')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'user'
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(100) NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'new',
        due_date DATE,
        file_original_name TEXT,
        file_stored_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      ALTER TABLE tasks
      ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        ip TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS login_attempts (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255),
        ip TEXT,
        success BOOLEAN NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mail_outbox (
        id SERIAL PRIMARY KEY,
        to_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    for (const seed of SEED_USERS) {
      const { rows: existing } = await client.query(
        "SELECT id, role FROM users WHERE LOWER(email) = LOWER($1)",
        [seed.email]
      );

      if (!existing[0]) {
        const passwordHash = await bcrypt.hash(seed.password, 10);
        const { rows } = await client.query(
          "INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id",
          [seed.email, passwordHash, seed.role]
        );

        if (seed.demoTask) {
          await client.query(
            `INSERT INTO tasks (user_id, title, description, status, due_date)
             VALUES ($1, $2, $3, $4, $5)`,
            [
              rows[0].id,
              seed.demoTask.title,
              seed.demoTask.description,
              seed.demoTask.status,
              seed.demoTask.dueDate
            ]
          );
        }

        logger.info(
          { event: "seed_user_created", email: seed.email, role: seed.role },
          `Создан тестовый пользователь ${seed.email} с ролью ${seed.role}`
        );
      }
    }

    await client.query(`
      UPDATE tasks
      SET user_id = (SELECT id FROM users ORDER BY id LIMIT 1)
      WHERE user_id IS NULL
    `);
  } finally {
    client.release();
  }
}

function formatDateOnly(value) {
  if (!value) {
    return null;
  }

  if (typeof value === "string") {
    return value.slice(0, 10);
  }

  const date = new Date(value);
  const pad = number => String(number).padStart(2, "0");

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function mapTask(row) {
  return {
    id: row.id,
    userId: row.user_id,
    ownerEmail: row.owner_email || null,
    title: row.title,
    description: row.description,
    status: row.status,
    dueDate: formatDateOnly(row.due_date),
    file: row.file_stored_name
      ? {
          originalName: row.file_original_name,
          storedName: row.file_stored_name
        }
      : null,
    createdAt: row.created_at
  };
}

module.exports = { pool, initDb, mapTask };
