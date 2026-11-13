const STATUSES = {
    new: "Новая",
    "in-progress": "В работе",
    done: "Выполнена"
};

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidDateOnly(value) {
    if (typeof value !== "string" || !DATE_REGEX.test(value)) {
        return false;
    }

    const [year, month, day] = value.split("-").map(Number);

    if (month < 1 || month > 12 || day < 1) {
        return false;
    }

    const daysInMonth =
        month === 2
            ? isLeapYear(year) ? 29 : 28
            : [4, 6, 9, 11].includes(month) ? 30 : 31;

    return day <= daysInMonth;
}

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateTaskPayload(payload, { partial = false } = {}) {
    const errors = [];
    const data = {};

    if (!isPlainObject(payload)) {
        return {
            errors: ["Тело запроса должно быть JSON-объектом или form-data."],
            data: null
        };
    }

    if (!partial || payload.title !== undefined) {
        if (typeof payload.title !== "string" || payload.title.trim().length === 0) {
            errors.push("Поле \"title\" обязательно и должно быть непустой строкой.");
        } else if (payload.title.trim().length > 100) {
            errors.push("Поле \"title\" не должно превышать 100 символов.");
        } else {
            data.title = payload.title.trim();
        }
    }

    if (!partial || payload.description !== undefined) {
        if (payload.description === undefined || payload.description === "") {
            data.description = "";
        } else if (typeof payload.description !== "string") {
            errors.push("Поле \"description\" должно быть строкой.");
        } else if (payload.description.trim().length > 2000) {
            errors.push("Поле \"description\" не должно превышать 2000 символов.");
        } else {
            data.description = payload.description.trim();
        }
    }

    if (!partial || payload.status !== undefined) {
        if (payload.status === undefined) {
            data.status = "new";
        } else if (!STATUSES[payload.status]) {
            errors.push(
                `Поле "status" должно быть одним из: ${Object.keys(STATUSES).join(", ")}.`
            );
        } else {
            data.status = payload.status;
        }
    }

    if (!partial || payload.dueDate !== undefined) {
        if (payload.dueDate === undefined || payload.dueDate === "") {
            data.dueDate = null;
        } else if (!isValidDateOnly(payload.dueDate)) {
            errors.push("Поле \"dueDate\" должно быть существующей датой в формате ГГГГ-ММ-ДД.");
        } else {
            data.dueDate = payload.dueDate;
        }
    }

    return { errors, data: errors.length > 0 ? null : data };
}

function parseTaskId(rawId) {
    const value = String(rawId);

    if (!/^\d+$/.test(value)) {
        return null;
    }

    const id = Number(value);

    if (!Number.isSafeInteger(id) || id <= 0) {
        return null;
    }

    return id;
}

module.exports = { STATUSES, validateTaskPayload, parseTaskId };
