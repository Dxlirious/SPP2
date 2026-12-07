const { Pool, types } = require("pg");
const bcrypt = require("bcryptjs");

types.setTypeParser(1082, value => value);

const pool = new Pool({
    host: process.env.PGHOST || "localhost",
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || "tasks",
    user: process.env.PGUSER || "tasks",
    password: process.env.PGPASSWORD || "tasks_pass"
});

const DEMO_EMAIL = "demo@example.com";
const DEMO_PASSWORD = "demo12345";
const TEST_EMAIL = "test@example.com";
const TEST_PASSWORD = "test12345";

async function initDb() {
    const client = await pool.connect();

    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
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

        try {
            await client.query(
                "ALTER TABLE tasks ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE"
            );
        } catch (error) {
            const alreadyExists =
                error.code === "42701" || /already exists/i.test(error.message);

            if (!alreadyExists) {
                throw error;
            }
        }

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

        const { rows: userRows } = await client.query(
            "SELECT COUNT(*)::int AS count FROM users"
        );

        if (userRows[0].count === 0) {
            const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

            const { rows } = await client.query(
                "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id",
                [DEMO_EMAIL, passwordHash]
            );

            await client.query(
                "UPDATE tasks SET user_id = $1 WHERE user_id IS NULL",
                [rows[0].id]
            );

            console.log(
                `Создан демо-пользователь: ${DEMO_EMAIL} / ${DEMO_PASSWORD}`
            );
        } else {
            await client.query(
                `UPDATE tasks SET user_id = (SELECT id FROM users ORDER BY id LIMIT 1)
                 WHERE user_id IS NULL`
            );
        }

        const { rows: testUserRows } = await client.query(
            "SELECT id FROM users WHERE LOWER(email) = LOWER($1)",
            [TEST_EMAIL]
        );

        if (!testUserRows[0]) {
            const testPasswordHash = await bcrypt.hash(TEST_PASSWORD, 10);

            const { rows } = await client.query(
                "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id",
                [TEST_EMAIL, testPasswordHash]
            );

            await client.query(
                `INSERT INTO tasks (user_id, title, description, status, due_date)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                    rows[0].id,
                    "Проверить вторую учётную запись",
                    "Демонстрационная задача второго тестового пользователя.",
                    "new",
                    "2026-12-31"
                ]
            );

            console.log(
                `Создан тестовый пользователь: ${TEST_EMAIL} / ${TEST_PASSWORD}`
            );
        }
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
