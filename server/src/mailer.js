const nodemailer = require("nodemailer");
const { pool } = require("./db");
const { logger } = require("./logger");

const SMTP_HOST = process.env.SMTP_HOST || "";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const MAIL_FROM = process.env.MAIL_FROM || "no-reply@todo.local";

const smtpConfigured = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS);

const transport = smtpConfigured
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465,
      auth: {
        user: SMTP_USER,
        pass: SMTP_PASS
      }
    })
  : null;

function isDevMail() {
  return !smtpConfigured;
}

async function sendMail({ to, subject, text }, dbPool = pool) {
  if (transport) {
    await transport.sendMail({
      from: MAIL_FROM,
      to,
      subject,
      text
    });

    logger.info(
      { event: "mail_sent", mode: "smtp", to, subject },
      "Письмо отправлено через SMTP"
    );

    return { mode: "smtp" };
  }

  await dbPool.query(
    "INSERT INTO mail_outbox (to_email, subject, body) VALUES ($1, $2, $3)",
    [to, subject, text]
  );

  logger.info(
    { event: "mail_queued_dev", mode: "dev", to, subject },
    "Письмо сохранено в dev mail_outbox"
  );

  return { mode: "dev" };
}

module.exports = { sendMail, isDevMail };
