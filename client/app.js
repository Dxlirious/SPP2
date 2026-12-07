const API_URL = "/api/tasks";
const AUTH_URL = "/api/auth";

const STATUSES = {
    new: "Новая",
    "in-progress": "В работе",
    done: "Выполнена"
};

const state = {
    user: null,
    tasks: [],
    sessions: [],
    filter: "all",
    editingId: null,
    loading: false,
    resetToken: null
};

const elements = {
    authScreen: document.getElementById("auth-screen"),
    authSubtitle: document.getElementById("auth-subtitle"),
    authLinks: document.querySelector(".auth-links"),
    loginForm: document.getElementById("login-form"),
    loginEmail: document.getElementById("login-email"),
    loginPassword: document.getElementById("login-password"),
    showRegister: document.getElementById("show-register"),
    registerForm: document.getElementById("register-form"),
    registerEmail: document.getElementById("register-email"),
    registerPassword: document.getElementById("register-password"),
    registerCancel: document.getElementById("register-cancel"),
    forgotForm: document.getElementById("forgot-form"),
    forgotEmail: document.getElementById("forgot-email"),
    forgotCancel: document.getElementById("forgot-cancel"),
    resetForm: document.getElementById("reset-form"),
    resetPassword: document.getElementById("reset-password"),
    showForgot: document.getElementById("show-forgot"),
    showOutbox: document.getElementById("show-outbox"),
    devOutbox: document.getElementById("dev-outbox"),
    outboxList: document.getElementById("outbox-list"),

    app: document.getElementById("app"),
    userEmail: document.getElementById("user-email"),
    logoutButton: document.getElementById("logout-button"),
    sessionsButton: document.getElementById("sessions-button"),
    sessionsPanel: document.getElementById("sessions-panel"),
    sessionsList: document.getElementById("sessions-list"),
    revokeAll: document.getElementById("revoke-all"),
    sessionsClose: document.getElementById("sessions-close"),

    toasts: document.getElementById("toasts"),
    form: document.getElementById("task-form"),
    formHeading: document.getElementById("form-heading"),
    taskId: document.getElementById("task-id"),
    title: document.getElementById("title"),
    description: document.getElementById("description"),
    status: document.getElementById("status"),
    dueDate: document.getElementById("dueDate"),
    attachment: document.getElementById("attachment"),
    currentFile: document.getElementById("current-file"),
    submitButton: document.getElementById("submit-button"),
    cancelEdit: document.getElementById("cancel-edit"),
    filterStatus: document.getElementById("filter-status"),
    taskCount: document.getElementById("task-count"),
    taskList: document.getElementById("task-list"),
    empty: document.getElementById("empty"),
    loading: document.getElementById("loading")
};

class ApiError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

async function apiRequest(url, options = {}) {
    const { skipAuthRedirect = false, ...fetchOptions } = options;
    let response;

    try {
        response = await fetch(url, fetchOptions);
    } catch {
        throw new ApiError(
            "Не удалось связаться с сервером. Проверьте, запущен ли сервис.",
            0
        );
    }

    let data = null;

    try {
        data = await response.json();
    } catch {
    }

    if (!response.ok) {
        let message =
            (data && data.message) ||
            `Сервер вернул ошибку (HTTP ${response.status}).`;

        if (data && Array.isArray(data.errors) && data.errors.length > 0) {
            message += " " + data.errors.join(" ");
        }

        if (response.status === 401 && !skipAuthRedirect && state.user) {
            state.user = null;
            state.tasks = [];
            showAuth("login", "Сессия истекла. Войдите снова.");
        }

        throw new ApiError(message, response.status);
    }

    return data;
}

function showToast(message, type = "error") {
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;

    elements.toasts.appendChild(toast);

    setTimeout(() => {
        toast.classList.add("toast-hide");
        setTimeout(() => toast.remove(), 300);
    }, type === "error" ? 6000 : 3000);
}

function formatDate(isoDate) {
    if (!isoDate) {
        return "не указана";
    }

    const [year, month, day] = isoDate.split("-");

    return `${day}.${month}.${year}`;
}

function formatDateTime(value) {
    if (!value) {
        return "—";
    }

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        return "—";
    }

    return date.toLocaleString("ru-RU");
}

function showAuth(view = "login", message = "") {
    elements.app.classList.add("hidden");
    elements.authScreen.classList.remove("hidden");

    const forms = {
        login: elements.loginForm,
        register: elements.registerForm,
        forgot: elements.forgotForm,
        reset: elements.resetForm
    };

    for (const form of Object.values(forms)) {
        form.classList.add("hidden");
    }

    forms[view].classList.remove("hidden");

    for (const toggle of document.querySelectorAll(".password-toggle")) {
        const input = document.getElementById(toggle.dataset.target);

        if (input) {
            input.type = "password";
        }

        toggle.textContent = "👁";
    }

    const titles = {
        login: "Вход в систему",
        register: "Регистрация",
        forgot: "Восстановление доступа",
        reset: "Новый пароль"
    };

    elements.authSubtitle.textContent = message || titles[view];
    elements.authLinks.classList.toggle("hidden", view === "reset");

    if (view !== "login") {
        elements.devOutbox.classList.add("hidden");
    }
}

function showApp() {
    elements.authScreen.classList.add("hidden");
    elements.app.classList.remove("hidden");
    elements.userEmail.textContent = state.user ? state.user.email : "";
    elements.sessionsPanel.classList.add("hidden");
    loadTasks();
}

async function login(event) {
    event.preventDefault();

    const email = elements.loginEmail.value.trim();
    const password = elements.loginPassword.value;

    if (!email || !password) {
        showToast("Введите email и пароль.");
        return;
    }

    try {
        const data = await apiRequest(`${AUTH_URL}/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
            skipAuthRedirect: true
        });

        state.user = data.user;
        elements.loginForm.reset();
        elements.loginPassword.value = "";
        showApp();
        showToast("Вы вошли в систему.", "success");
    } catch (error) {
        showToast(error.message);
    }
}

async function register(event) {
    event.preventDefault();

    const email = elements.registerEmail.value.trim();
    const password = elements.registerPassword.value;

    if (!email || !password) {
        showToast("Введите email и пароль.");
        return;
    }

    try {
        const data = await apiRequest(`${AUTH_URL}/register`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email, password }),
            skipAuthRedirect: true
        });

        state.user = data.user;
        elements.registerForm.reset();
        showApp();
        showToast("Аккаунт создан.", "success");
    } catch (error) {
        showToast(error.message);
    }
}

async function requestPasswordReset(event) {
    event.preventDefault();

    const email = elements.forgotEmail.value.trim();

    if (!email) {
        showToast("Введите email.");
        return;
    }

    try {
        const data = await apiRequest(`${AUTH_URL}/forgot-password`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email }),
            skipAuthRedirect: true
        });

        elements.forgotForm.reset();
        showToast(data.message, "success");
        showAuth("login");
    } catch (error) {
        showToast(error.message);
    }
}

async function resetPassword(event) {
    event.preventDefault();

    const newPassword = elements.resetPassword.value;

    if (!newPassword) {
        showToast("Введите новый пароль.");
        return;
    }

    try {
        const data = await apiRequest(`${AUTH_URL}/reset-password`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: state.resetToken, newPassword }),
            skipAuthRedirect: true
        });

        state.resetToken = null;
        elements.resetForm.reset();
        window.history.replaceState({}, "", window.location.pathname);
        showToast(data.message, "success");
        showAuth("login");
    } catch (error) {
        showToast(error.message);
    }
}

async function logout() {
    try {
        await apiRequest(`${AUTH_URL}/logout`, {
            method: "POST",
            skipAuthRedirect: true
        });
    } catch (error) {
        showToast(error.message);
    }

    state.user = null;
    state.tasks = [];
    state.sessions = [];
    state.editingId = null;
    resetForm();
    showAuth("login");
    showToast("Вы вышли из системы.", "success");
}

async function toggleOutbox() {
    if (!elements.devOutbox.classList.contains("hidden")) {
        elements.devOutbox.classList.add("hidden");
        return;
    }

    try {
        const mails = await apiRequest("/api/mail-outbox", {
            skipAuthRedirect: true
        });

        elements.outboxList.innerHTML = "";

        if (mails.length === 0) {
            const empty = document.createElement("p");
            empty.className = "auth-hint";
            empty.textContent = "Писем пока нет.";
            elements.outboxList.appendChild(empty);
        }

        for (const mail of mails) {
            const item = document.createElement("div");
            item.className = "outbox-item";

            const header = document.createElement("strong");
            header.textContent = `${mail.to} — ${mail.subject} (${formatDateTime(mail.createdAt)})`;

            const body = document.createElement("pre");
            body.textContent = mail.body;

            item.append(header, body);
            elements.outboxList.appendChild(item);
        }

        elements.devOutbox.classList.remove("hidden");
    } catch (error) {
        showToast(error.message);
    }
}

async function openSessions() {
    try {
        state.sessions = await apiRequest("/api/sessions");
        renderSessions();
        elements.sessionsPanel.classList.remove("hidden");
    } catch (error) {
        if (error.status !== 401) {
            showToast(error.message);
        }
    }
}

function renderSessions() {
    elements.sessionsList.innerHTML = "";

    for (const session of state.sessions) {
        const item = document.createElement("div");
        item.className = "session-item";

        const info = document.createElement("div");

        const title = document.createElement("strong");
        title.textContent = session.current
            ? "Текущая сессия"
            : `Сессия #${session.id}`;

        const details = document.createElement("p");
        details.className = "session-details";
        details.textContent = [
            `IP: ${session.ip || "неизвестен"}`,
            `Начата: ${formatDateTime(session.createdAt)}`,
            `Действует до: ${formatDateTime(session.expiresAt)}`
        ].join(" · ");

        const agent = document.createElement("p");
        agent.className = "session-details";
        agent.textContent = session.userAgent || "браузер неизвестен";

        info.append(title, details, agent);

        const revokeButton = document.createElement("button");
        revokeButton.type = "button";
        revokeButton.className = "button danger";
        revokeButton.textContent = "Завершить";
        revokeButton.addEventListener("click", () => revokeSession(session));

        item.append(info, revokeButton);
        elements.sessionsList.appendChild(item);
    }
}

async function revokeSession(session) {
    try {
        await apiRequest(`/api/sessions/${session.id}`, { method: "DELETE" });

        if (session.current) {
            state.user = null;
            state.tasks = [];
            showAuth("login", "Сессия завершена. Войдите снова.");
            showToast("Текущая сессия завершена.", "success");
            return;
        }

        showToast("Сессия завершена.", "success");
        await openSessions();
    } catch (error) {
        showToast(error.message);
    }
}

async function revokeOtherSessions() {
    try {
        const data = await apiRequest("/api/sessions", { method: "DELETE" });
        showToast(
            `Завершено сессий: ${data.revoked}.`,
            "success"
        );
        await openSessions();
    } catch (error) {
        showToast(error.message);
    }
}

async function loadTasks() {
    state.loading = true;
    elements.loading.classList.remove("hidden");
    elements.taskList.innerHTML = "";

    try {
        const query = state.filter === "all" ? "" : `?status=${state.filter}`;
        state.tasks = await apiRequest(`${API_URL}${query}`);
        renderTasks();
    } catch (error) {
        if (error.status !== 401) {
            showToast(error.message);
        }

        state.tasks = [];
        renderTasks();
    } finally {
        state.loading = false;
        elements.loading.classList.add("hidden");
    }
}

function renderTasks() {
    elements.taskList.innerHTML = "";
    elements.taskCount.textContent = state.tasks.length;
    elements.empty.classList.toggle("hidden", state.tasks.length > 0);

    for (const task of state.tasks) {
        elements.taskList.appendChild(buildTaskCard(task));
    }
}

function buildTaskCard(task) {
    const card = document.createElement("article");
    card.className = "task-card";

    const header = document.createElement("div");
    header.className = "task-header";

    const title = document.createElement("h3");
    title.textContent = task.title;

    const statusBadge = document.createElement("span");
    statusBadge.className = `status status-${task.status}`;
    statusBadge.textContent = STATUSES[task.status] || task.status;

    header.append(title, statusBadge);
    card.appendChild(header);

    if (task.description) {
        const description = document.createElement("p");
        description.className = "description";
        description.textContent = task.description;
        card.appendChild(description);
    }

    const date = document.createElement("p");
    date.className = "date";
    const dateLabel = document.createElement("strong");
    dateLabel.textContent = "Ожидаемая дата завершения: ";
    date.append(dateLabel, document.createTextNode(formatDate(task.dueDate)));
    card.appendChild(date);

    const file = document.createElement("p");
    file.className = "file";
    const fileLabel = document.createElement("strong");
    fileLabel.textContent = "Прикреплённый файл: ";
    file.appendChild(fileLabel);

    if (task.file) {
        const link = document.createElement("a");
        link.href = `/uploads/${task.file.storedName}`;
        link.target = "_blank";
        link.download = task.file.originalName;
        link.textContent = task.file.originalName;
        file.appendChild(link);
    } else {
        file.append(document.createTextNode("отсутствует"));
    }

    card.appendChild(file);

    const statusRow = document.createElement("div");
    statusRow.className = "status-row";

    const statusLabel = document.createElement("label");
    statusLabel.textContent = "Изменить статус: ";

    const statusSelect = document.createElement("select");

    for (const [value, caption] of Object.entries(STATUSES)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = caption;
        option.selected = value === task.status;
        statusSelect.appendChild(option);
    }

    const statusButton = document.createElement("button");
    statusButton.type = "button";
    statusButton.className = "button secondary";
    statusButton.textContent = "Сохранить";
    statusButton.addEventListener("click", async () => {
        await updateTaskStatus(task.id, statusSelect.value);
    });

    statusLabel.appendChild(statusSelect);
    statusRow.append(statusLabel, statusButton);
    card.appendChild(statusRow);

    const actions = document.createElement("div");
    actions.className = "task-actions";

    const editButton = document.createElement("button");
    editButton.type = "button";
    editButton.className = "button";
    editButton.textContent = "Редактировать";
    editButton.addEventListener("click", () => startEditing(task));

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "button danger";
    deleteButton.textContent = "Удалить";
    deleteButton.addEventListener("click", () => deleteTask(task));

    actions.append(editButton, deleteButton);
    card.appendChild(actions);

    return card;
}

async function saveTask(event) {
    event.preventDefault();

    if (state.loading) {
        return;
    }

    const title = elements.title.value.trim();

    if (!title) {
        showToast("Название задачи обязательно для заполнения.");
        elements.title.focus();
        return;
    }

    const formData = new FormData();
    formData.append("title", title);
    formData.append("description", elements.description.value.trim());
    formData.append("status", elements.status.value);
    formData.append("dueDate", elements.dueDate.value);

    const file = elements.attachment.files[0];

    if (file) {
        formData.append("attachment", file);
    }

    const isEditing = state.editingId !== null;
    const url = isEditing ? `${API_URL}/${state.editingId}` : API_URL;
    const method = isEditing ? "PUT" : "POST";

    try {
        await apiRequest(url, { method, body: formData });

        showToast(
            isEditing ? "Задача успешно обновлена." : "Задача успешно создана.",
            "success"
        );

        resetForm();
        await loadTasks();
    } catch (error) {
        showToast(error.message);
    }
}

async function updateTaskStatus(id, status) {
    try {
        await apiRequest(`${API_URL}/${id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status })
        });

        showToast("Статус задачи обновлён.", "success");
        await loadTasks();
    } catch (error) {
        showToast(error.message);
    }
}

async function deleteTask(task) {
    const confirmed = window.confirm(`Удалить задачу «${task.title}»?`);

    if (!confirmed) {
        return;
    }

    try {
        await apiRequest(`${API_URL}/${task.id}`, { method: "DELETE" });

        showToast("Задача удалена.", "success");

        if (state.editingId === task.id) {
            resetForm();
        }

        await loadTasks();
    } catch (error) {
        showToast(error.message);
    }
}

function startEditing(task) {
    state.editingId = task.id;

    elements.formHeading.textContent = `Редактировать задачу #${task.id}`;
    elements.taskId.value = task.id;
    elements.title.value = task.title;
    elements.description.value = task.description || "";
    elements.status.value = task.status;
    elements.dueDate.value = task.dueDate || "";
    elements.attachment.value = "";

    if (task.file) {
        elements.currentFile.textContent =
            `Текущий файл: ${task.file.originalName} (новый файл заменит его)`;
        elements.currentFile.classList.remove("hidden");
    } else {
        elements.currentFile.classList.add("hidden");
    }

    elements.submitButton.textContent = "Сохранить изменения";
    elements.cancelEdit.classList.remove("hidden");

    window.scrollTo({ top: 0, behavior: "smooth" });
    elements.title.focus();
}

function resetForm() {
    state.editingId = null;

    elements.form.reset();
    elements.formHeading.textContent = "Добавить задачу";
    elements.taskId.value = "";
    elements.currentFile.classList.add("hidden");
    elements.submitButton.textContent = "Создать задачу";
    elements.cancelEdit.classList.add("hidden");
}

function bindEvents() {
    for (const toggle of document.querySelectorAll(".password-toggle")) {
        toggle.addEventListener("click", () => {
            const input = document.getElementById(toggle.dataset.target);

            if (!input) {
                return;
            }

            const show = input.type === "password";
            input.type = show ? "text" : "password";
            toggle.textContent = show ? "🙈" : "👁";
            toggle.setAttribute(
                "aria-label",
                show ? "Скрыть пароль" : "Показать пароль"
            );
            input.focus();
        });
    }

    elements.loginForm.addEventListener("submit", login);
    elements.registerForm.addEventListener("submit", register);
    elements.forgotForm.addEventListener("submit", requestPasswordReset);
    elements.resetForm.addEventListener("submit", resetPassword);

    elements.showRegister.addEventListener("click", () => showAuth("register"));
    elements.registerCancel.addEventListener("click", () => showAuth("login"));
    elements.forgotCancel.addEventListener("click", () => showAuth("login"));
    elements.showForgot.addEventListener("click", event => {
        event.preventDefault();
        showAuth("forgot");
    });

    elements.showOutbox.addEventListener("click", event => {
        event.preventDefault();
        toggleOutbox();
    });

    elements.logoutButton.addEventListener("click", logout);
    elements.sessionsButton.addEventListener("click", openSessions);
    elements.sessionsClose.addEventListener("click", () => {
        elements.sessionsPanel.classList.add("hidden");
    });
    elements.revokeAll.addEventListener("click", revokeOtherSessions);

    elements.form.addEventListener("submit", saveTask);
    elements.cancelEdit.addEventListener("click", resetForm);

    elements.filterStatus.addEventListener("change", () => {
        state.filter = elements.filterStatus.value;
        loadTasks();
    });
}

async function init() {
    bindEvents();

    const params = new URLSearchParams(window.location.search);
    const resetToken = params.get("reset");

    if (resetToken) {
        state.resetToken = resetToken;
        showAuth("reset", "Введите новый пароль для восстановления доступа.");
        return;
    }

    try {
        const data = await apiRequest(`${AUTH_URL}/me`, {
            skipAuthRedirect: true
        });

        state.user = data.user;
        showApp();
    } catch {
        showAuth("login");
    }
}

init();
