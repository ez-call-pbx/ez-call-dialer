const moment = require("moment-timezone");

const LEVELS = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

class Logger {
  constructor(serverConfig = {}) {
    this.timezone = serverConfig.timezone || "America/Sao_Paulo";
    this.threshold = LEVELS[(serverConfig.logLevel || "INFO").toUpperCase()] || LEVELS.INFO;
    this.scope = serverConfig.scope || null;
  }

  child(scope) {
    return new Logger({ timezone: this.timezone, logLevel: this._levelName(), scope });
  }

  _levelName() {
    return Object.keys(LEVELS).find((k) => LEVELS[k] === this.threshold) || "INFO";
  }

  _ts() {
    return moment().tz(this.timezone).format("YYYY-MM-DD HH:mm:ss.SSS");
  }

  _write(level, args) {
    if (LEVELS[level] < this.threshold) return;
    const head = this.scope ? `[${this._ts()}] [${level}] [${this.scope}]` : `[${this._ts()}] [${level}]`;
    const sink = level === "ERROR" ? console.error : level === "WARN" ? console.warn : console.log;
    sink(head, ...args);
  }

  debug(...args) { this._write("DEBUG", args); }
  info(...args)  { this._write("INFO",  args); }
  warn(...args)  { this._write("WARN",  args); }
  error(...args) { this._write("ERROR", args); }
}

module.exports = Logger;
