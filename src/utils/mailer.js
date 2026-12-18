import nodemailer from "nodemailer";

let transporter;

/** Sends an email when SMTP is configured; silently skips otherwise. */
export async function sendMail(to, subject, text) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) return false;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;border:1px solid #eee;border-radius:12px">
    <h2 style="color:#9a3412;margin:0 0 12px">CaterPro</h2>
    <p style="color:#333;font-size:15px;line-height:1.6">${text}</p>
    <p style="color:#888;font-size:12px;margin-top:24px">You received this email because you have an account on CaterPro.</p></div>`;
  await transporter.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text, html });
  return true;
}
