const { Pool, types } = require("pg");

types.setTypeParser(1082, value => value);

const pool = new Pool({
    host: process.env.PGHOST || "localhost",
    port: Number(process.env.PGPORT || 5432),
    database: process.env.PGDATABASE || "tasks",
    user: process.env.PGUSER || "tasks",
    password: process.env.PGPASSWORD || "tasks_pass"
});

async function initDb() {
    const client = await pool.connect();

    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS tasks (
                id SERIAL PRIMARY KEY,
                title VARCHAR(100) NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                status VARCHAR(20) NOT NULL DEFAULT 'new',
                due_date DATE,
                file_original_name TEXT,
                file_stored_name TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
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
