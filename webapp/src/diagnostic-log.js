const LIMIT = 50;

export class DiagnosticLog {
  constructor(getSecrets = () => []) {
    this.getSecrets = getSecrets;
    this.events = [];
    this.onChange = null;
  }

  add(area, message, details = {}) {
    const event = {
      at: new Date().toLocaleTimeString("ja-JP", { hour12: false }),
      area,
      message,
      details: this.clean(details),
    };
    this.events.push(event);
    this.events.splice(0, Math.max(0, this.events.length - LIMIT));
    this.onChange?.();
  }

  clean(value) {
    let text;
    try {
      text = typeof value === "string" ? value : JSON.stringify(value);
    } catch {
      text = String(value);
    }
    for (const secret of this.getSecrets()) {
      if (secret) text = text.split(secret).join("[REDACTED]");
    }
    text = text
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  text() {
    if (!this.events.length) return "記録はまだありません。";
    return this.events.map((event) => {
      const details = event.details && Object.keys(event.details).length
        ? ` ${JSON.stringify(event.details)}`
        : "";
      return `${event.at} [${event.area}] ${event.message}${details}`;
    }).join("\n");
  }
}
