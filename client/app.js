const API_URL = "/api/tasks";

const STATUSES = {
    new: "Новая",
    "in-progress": "В работе",
    done: "Выполнена"
};

const state = {
    tasks: [],
    filter: "all",
    editingId: null,
    loading: false
};

const elements = {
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
    let response;

    try {
        response = await fetch(url, options);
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

async function loadTasks() {
    state.loading = true;
    elements.loading.classList.remove("hidden");
    elements.taskList.innerHTML = "";

    try {
        const query = state.filter === "all" ? "" : `?status=${state.filter}`;
        state.tasks = await apiRequest(`${API_URL}${query}`);
        renderTasks();
    } catch (error) {
        showToast(error.message);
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

elements.form.addEventListener("submit", saveTask);
elements.cancelEdit.addEventListener("click", resetForm);

elements.filterStatus.addEventListener("change", () => {
    state.filter = elements.filterStatus.value;
    loadTasks();
});

loadTasks();
