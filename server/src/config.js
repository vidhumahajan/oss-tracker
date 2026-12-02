// All settings the server needs, read once from environment variables.
// Secrets live in a .env file on your laptop and never go to GitHub.
import "dotenv/config";

const required = [
  "MONGODB_URI",
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "JWT_SECRET",
  "TOKEN_ENCRYPTION_KEY",
];

// Stop at startup if a setting is missing. That is easier to debug
// than a crash later in the middle of a login.
for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing environment variable: ${key}`);
  }
}

// The encryption key must be exactly 32 bytes, written as 64 hex characters.
if (!/^[0-9a-f]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY)) {
  throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hex characters");
}

// Session emails show dates in this zone. A typo here would make every
// email fail later, so it is checked now.
const timeZone = process.env.TIME_ZONE || "Asia/Kolkata";
try {
  new Intl.DateTimeFormat("en", { timeZone });
} catch {
  throw new Error(`TIME_ZONE is not a time zone name: ${timeZone}`);
}

export const config = {
  port: Number(process.env.PORT) || 4000,
  mongoUri: process.env.MONGODB_URI,
  githubClientId: process.env.GITHUB_CLIENT_ID,
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET,
  jwtSecret: process.env.JWT_SECRET,
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY,

  // The address people type in the browser.
  // On your laptop that is the Vite dev server. Once deployed it is your site URL.
  appUrl: (process.env.APP_URL || "http://localhost:5173").replace(/\/$/, ""),

  // GitHub usernames that are always admins, for example "alice,bob".
  // This is how the first admin gets in. They cannot be demoted or banned from the panel.
  ownerLogins: (process.env.ADMIN_LOGINS || "")
    .split(",")
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean),

  // Optional. Without a key, "Write summary" is switched off and the
  // generate route answers 503. Existing summaries can still be read.
  // Any OpenAI-compatible chat completions address works. The default is
  // Groq, which has a free plan.
  aiApiKey: process.env.AI_API_KEY || "",
  aiApiUrl: process.env.AI_API_URL || "https://api.groq.com/openai/v1/chat/completions",
  summaryModel: process.env.SUMMARY_MODEL || "openai/gpt-oss-120b",

  // Optional. A second GitHub OAuth app, used only by "Add it for me" on
  // the badge panel. It is separate from the login app because it asks for
  // permission to write to public repos, which login must never have.
  // Without both values, members copy the badge line by hand instead.
  badgeClientId: process.env.BADGE_GITHUB_CLIENT_ID || "",
  badgeClientSecret: process.env.BADGE_GITHUB_CLIENT_SECRET || "",

  // Optional. How session emails are sent (services/mail.js). With
  // BREVO_API_KEY, every email goes through Brevo's HTTP API, which works on
  // hosts that block SMTP ports. Without it, the SMTP settings below are
  // used. With neither, no email is sent and everything else works as before.
  brevoApiKey: process.env.BREVO_API_KEY || "",
  smtpHost: process.env.SMTP_HOST || "",
  smtpPort: Number(process.env.SMTP_PORT) || 587,
  smtpUser: process.env.SMTP_USER || "",
  smtpPass: process.env.SMTP_PASS || "",
  // The "From" line, for example "OSS Tracker <you@example.com>", used in
  // both modes. Gmail only allows your own address here, and Brevo only
  // allows a sender you have verified.
  mailFrom: process.env.MAIL_FROM || process.env.SMTP_USER || "",
  // Where new session requests and reminders for the admins go.
  adminEmail: process.env.ADMIN_EMAIL || "",
  timeZone,

  isProduction: process.env.NODE_ENV === "production",
  isTest: process.env.NODE_ENV === "test",
  // Set SYNC_ENABLED=false to stop the background sync, for example while debugging.
  syncEnabled: process.env.SYNC_ENABLED !== "false",
};

// The badge app must be its own OAuth app. "Add it for me" stays off
// otherwise (services/badge.js), and this says why.
if (config.badgeClientId && config.badgeClientId === config.githubClientId) {
  console.warn(
    "BADGE_GITHUB_CLIENT_ID is the login app's client ID. \"Add it for me\" is off until it names the separate badge app."
  );
}
