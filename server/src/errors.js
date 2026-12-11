const STATUS_CODES = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "CONTENT_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  422: "UNPROCESSABLE_ENTITY",
  429: "TOO_MANY_REQUESTS",
  500: "INTERNAL_SERVER_ERROR"
};

class HttpError extends Error {
  constructor(status, message, options = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = options.code || STATUS_CODES[status] || "HTTP_ERROR";
    this.errors = Array.isArray(options.errors) ? options.errors : undefined;
    this.headers = options.headers || {};
  }
}

function methodNotAllowed(allowedMethods) {
  const allowHeader = Array.isArray(allowedMethods)
    ? allowedMethods.join(", ")
    : String(allowedMethods);

  return (req, res, next) => {
    next(
      new HttpError(
        405,
        `Метод ${req.method} не поддерживается для ${req.baseUrl}${req.path}. Допустимые методы: ${allowHeader}.`,
        {
          code: "METHOD_NOT_ALLOWED",
          headers: { Allow: allowHeader }
        }
      )
    );
  };
}

function buildErrorBody(status, message, { code, errors, requestId } = {}) {
  const errorCode = code || STATUS_CODES[status] || "HTTP_ERROR";
  const body = {
    message,
    error: {
      code: errorCode,
      status,
      message
    }
  };

  if (Array.isArray(errors) && errors.length > 0) {
    body.errors = errors;
    body.error.errors = errors;
  }

  if (requestId) {
    body.error.requestId = requestId;
  }

  return body;
}

module.exports = {
  STATUS_CODES,
  HttpError,
  methodNotAllowed,
  buildErrorBody
};
