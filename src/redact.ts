// Secret redaction and payload bounds for everything a trace records (telemetry.ts, trace-messages.ts).
// Secret sanitization patterns
const PREFIXED_PATTERNS = [
  /nsec1[0-9a-z]{58}/g,
  /sk-ant-[0-9a-zA-Z_\-\.]+/g,
  /\bgl(pat|rt|dt|ptt|cbt|oas)-[0-9a-zA-Z_\-]+/g,
  /\bgh[pousr]_[0-9a-zA-Z]{36}\b/g,
  /ya29\.[0-9a-zA-Z_\-]+/g,
  /1\/\/[0-9a-zA-Z_\-]+/g,
  /\beyJ[a-zA-Z0-9_\-]{10,}\.eyJ[a-zA-Z0-9_\-]{10,}\.[a-zA-Z0-9_\-]+/g,
];

let cachedProcessSecrets: string[] | null = null;

export function _resetProcessSecretsCache(): void {
  cachedProcessSecrets = null;
}

function getProcessSecrets(): string[] {
  if (cachedProcessSecrets !== null) {
    return cachedProcessSecrets;
  }
  const secrets: string[] = [];
  const sensitiveKeys = [
    "BUZZ_PRIVATE_KEY",
    "BUZZ_AUTH_TAG",
    "GITLAB_TOKEN",
    "AGY_OAUTH_TOKEN_B64",
    "PHOENIX_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "MEETING_GATE_TOKEN",
  ];

  // Dynamic secret scanning: harvest any environment variable containing secret keywords
  for (const [key, val] of Object.entries(process.env)) {
    if (!val || typeof val !== "string" || val.length < 8) {continue;}
    if (/(KEY|TOKEN|SECRET|AUTH|PASSWORD|PRIVATE|NSEC)/i.test(key)) {
      secrets.push(val);
      try {
        const b64 = Buffer.from(val).toString("base64");
        if (b64.length >= 8) {secrets.push(b64);}
      } catch {
        // ignore
      }
    }
  }

  for (const key of sensitiveKeys) {
    const val = process.env[key];
    if (val && typeof val === "string" && val.length >= 8) {
      secrets.push(val);
      try {
        const b64 = Buffer.from(val).toString("base64");
        if (b64.length >= 8) {secrets.push(b64);}
      } catch {
        // ignore
      }
    }
  }

  // Deduplicate and sort descending by length to replace longer strings first
  cachedProcessSecrets = Array.from(new Set(secrets)).sort((a, b) => b.length - a.length);
  return cachedProcessSecrets;
}

export function redactSecrets(input: unknown): string {
  if (input === null || input === undefined) {
    return "";
  }
  let text = typeof input === "string" ? input : JSON.stringify(input);

  // 1. Exact match against known process secrets
  const processSecrets = getProcessSecrets();
  for (const secret of processSecrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }

  // 2. Prefixed patterns (Nostr, Anthropic, GitLab, GitHub, Google OAuth, JWT)
  for (const pattern of PREFIXED_PATTERNS) {
    text = text.replace(pattern, "[REDACTED]");
  }

  return text;
}

export function truncatePayload(text: string, maxLen = 8192): string {
  if (!text) {return "";}
  if (text.length <= maxLen) {return text;}
  return text.slice(0, maxLen) + "... [TRUNCATED]";
}
