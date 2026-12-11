const crypto = require("crypto");

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|authorization|cookie|set-cookie|api[_-]?key/i;

function serializeError(error) {
  if (!(error instanceof Error)) {
    return error;
  }

  return {
    name: error.name,
    message: error.message,
    code: error.code,
    status: error.status,
    stack: error.stack
  };
}

function redactSensitive(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) {
    return value;
  }

  if (value instanceof Error) {
    return serializeError(value);
  }

  if (Array.isArray(value)) {
    return value.map(item => redactSensitive(item, depth + 1));
  }

  if (typeof value === "object") {
    const clean = {};

    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = redactSensitive(val, depth + 1);
      }
    }

    return clean;
  }

  return value;
}

function createLogger(options = {}) {
  const service = options.service || "todo-rest-api";
  const configuredLevel = String(
    options.level || process.env.LOG_LEVEL || "info"
  ).toLowerCase();
  const minLevel = LEVELS[configuredLevel] || LEVELS.info;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;

  function write(level, fieldsOrMsg, maybeMsg) {
    if ((LEVELS[level] || LEVELS.info) < minLevel) {
      return null;
    }

    let fields = {};
    let msg = "";

    if (typeof fieldsOrMsg === "string") {
      msg = fieldsOrMsg;
    } else if (fieldsOrMsg && typeof fieldsOrMsg === "object") {
      fields = redactSensitive(fieldsOrMsg);
      msg = typeof maybeMsg === "string" ? maybeMsg : fields.msg || "";
    }

    const record = {
      timestamp: new Date().toISOString(),
      level,
      service,
      ...fields,
      msg
    };

    const line = JSON.stringify(record) + "\n";
    const target = level === "error" ? stderr : stdout;
    target.write(line);

    return record;
  }

  return {
    debug: (fieldsOrMsg, maybeMsg) => write("debug", fieldsOrMsg, maybeMsg),
    info: (fieldsOrMsg, maybeMsg) => write("info", fieldsOrMsg, maybeMsg),
    warn: (fieldsOrMsg, maybeMsg) => write("warn", fieldsOrMsg, maybeMsg),
    error: (fieldsOrMsg, maybeMsg) => write("error", fieldsOrMsg, maybeMsg)
  };
}

const logger = createLogger();

function requestLogger(customLogger = logger) {
  return (req, res, next) => {
    const startNs = process.hrtime.bigint();
    const incomingId = req.headers["x-request-id"];
    const requestId =
      typeof incomingId === "string" && incomingId.trim().length > 0
        ? incomingId.trim().slice(0, 128)
        : crypto.randomUUID();

    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    res.on("finish", () => {
      const durationMs =
        Number(process.hrtime.bigint() - startNs) / 1e6;
      const statusCode = res.statusCode;
      const level =
        statusCode >= 500 ? "error" : statusCode >= 400 ? "warn" : "info";

      customLogger[level](
        {
          event: "http_request",
          requestId,
          method: req.method,
          url: req.originalUrl,
          statusCode,
          durationMs: Number(durationMs.toFixed(2)),
          ip: String(req.ip || "").replace(/^::ffff:/, ""),
          userId: req.user ? req.user.id : null,
          role: req.user ? req.user.role : null,
          userAgent: String(req.headers["user-agent"] || "").slice(0, 200)
        },
        `${req.method} ${req.originalUrl} ${statusCode}`
      );
    });

    next();
  };
}

module.exports = {
  LEVELS,
  createLogger,
  logger,
  requestLogger,
  redactSensitive
};
