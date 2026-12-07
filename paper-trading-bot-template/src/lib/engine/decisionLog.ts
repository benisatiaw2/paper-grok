import {
  appendFileSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  statfsSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { DECISION_LOG } from "@/lib/config";
import { statePath } from "@/lib/engine/store";

/**
 * Permanent decision log: append-only JSON lines on the data volume, one file per day
 * (decisions-YYYYMMDD.jsonl, the day is the Asia/Jakarta calendar day). It records what the engine saw and
 * decided. Nothing reads it to make a decision, and a write error never reaches the trading code.
 */
export type DecisionEvent = { kind: string } & Record<string, unknown>;

export type DecisionLogStatus = {
  enabled: boolean;
  dir: string | null;
  currentFile: string | null;
  files: number;
  totalBytes: number;
  maxTotalBytes: number;
  eventsWritten: number;
  eventsDropped: number;
  lastWriteAt: number | null;
  lastError: string | null;
  paused: string | null;
};

export interface DecisionSink {
  record(event: DecisionEvent, at: number): void;
  status(): DecisionLogStatus;
}

export class NullDecisionLog implements DecisionSink {
  record(): void {
    /* disabled */
  }
  status(): DecisionLogStatus {
    return {
      enabled: false,
      dir: null,
      currentFile: null,
      files: 0,
      totalBytes: 0,
      maxTotalBytes: 0,
      eventsWritten: 0,
      eventsDropped: 0,
      lastWriteAt: null,
      lastError: null,
      paused: null,
    };
  }
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const FILE_RE = /^decisions-(\d{8})\.jsonl$/;
export const DATE_RE = /^\d{8}$/;

/** Calendar day in Asia/Jakarta (UTC+7, no DST) as YYYYMMDD. */
export function dayKey(at: number): string {
  return new Date(at + WIB_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, "");
}

export function wibStamp(at: number): string {
  return new Date(at + WIB_OFFSET_MS).toISOString().replace("T", " ").slice(0, 19);
}

export function decisionLogDir(): string {
  const configured = process.env.DECISION_LOG_DIR?.trim();
  if (configured) return configured;
  return path.join(path.dirname(statePath()), "logs");
}

export function decisionLogMaxBytes(): number {
  const mb = Number(process.env.DECISION_LOG_MAX_MB);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : DECISION_LOG.maxTotalBytes;
}

export type LogFile = { name: string; date: string; bytes: number };

export class FileDecisionLog implements DecisionSink {
  private readonly dir: string;
  private readonly maxTotalBytes: number;
  private readonly maxAgeDays: number;
  private readonly minFreeBytes: number;
  private eventsWritten = 0;
  private eventsDropped = 0;
  private lastWriteAt: number | null = null;
  private lastError: string | null = null;
  private paused: string | null = null;
  private currentDay: string | null = null;
  private writesSinceCheck = 0;

  constructor(
    options: { dir?: string; maxTotalBytes?: number; maxAgeDays?: number; minFreeBytes?: number } = {},
  ) {
    this.dir = options.dir ?? decisionLogDir();
    this.maxTotalBytes = options.maxTotalBytes ?? decisionLogMaxBytes();
    this.maxAgeDays = options.maxAgeDays ?? DECISION_LOG.maxAgeDays;
    this.minFreeBytes = options.minFreeBytes ?? DECISION_LOG.minFreeBytes;
  }

  directory(): string {
    return this.dir;
  }

  filePath(date: string): string | null {
    return DATE_RE.test(date) ? path.join(this.dir, `decisions-${date}.jsonl`) : null;
  }

  /** Never throws. A failed write is counted and remembered, not raised. */
  record(event: DecisionEvent, at: number): void {
    try {
      const day = dayKey(at);
      if (day !== this.currentDay) {
        mkdirSync(/*turbopackIgnore: true*/ this.dir, { recursive: true });
        this.currentDay = day;
        this.maintain(at, day);
      } else if (++this.writesSinceCheck >= 200) {
        this.maintain(at, day);
      }
      if (this.paused) {
        this.eventsDropped += 1;
        return;
      }
      const line = JSON.stringify({ t: at, wib: wibStamp(at), ...event });
      appendFileSync(/*turbopackIgnore: true*/ path.join(this.dir, `decisions-${day}.jsonl`), `${line}\n`);
      this.eventsWritten += 1;
      this.lastWriteAt = at;
    } catch (error) {
      this.eventsDropped += 1;
      this.lastError = error instanceof Error ? error.message : "write failed";
    }
  }

  /** Delete old days, enforce the total cap and the free-space guard. Today's file is never deleted. */
  private maintain(at: number, today: string): void {
    this.writesSinceCheck = 0;
    const files = this.listFiles();
    const cutoff = dayKey(at - this.maxAgeDays * 24 * 60 * 60 * 1000);
    let total = files.reduce((sum, file) => sum + file.bytes, 0);
    for (const file of files) {
      if (file.date === today) continue;
      if (file.date < cutoff || total > this.maxTotalBytes) {
        try {
          unlinkSync(/*turbopackIgnore: true*/ path.join(this.dir, file.name));
          total -= file.bytes;
        } catch (error) {
          this.lastError = error instanceof Error ? error.message : "delete failed";
        }
      }
    }
    if (total > this.maxTotalBytes) {
      this.paused = `size cap ${Math.round(this.maxTotalBytes / 1024 / 1024)} MB reached by today's file`;
      return;
    }
    try {
      const fs = statfsSync(/*turbopackIgnore: true*/ this.dir);
      const free = Number(fs.bavail) * Number(fs.bsize);
      this.paused = free < this.minFreeBytes ? `volume free space ${Math.round(free / 1024 / 1024)} MB is below the guard` : null;
    } catch {
      this.paused = null;
    }
  }

  listFiles(): LogFile[] {
    if (!existsSync(/*turbopackIgnore: true*/ this.dir)) return [];
    const out: LogFile[] = [];
    for (const name of readdirSync(/*turbopackIgnore: true*/ this.dir)) {
      const match = FILE_RE.exec(name);
      if (!match?.[1]) continue;
      try {
        out.push({ name, date: match[1], bytes: statSync(/*turbopackIgnore: true*/ path.join(this.dir, name)).size });
      } catch {
        /* removed meanwhile */
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  status(): DecisionLogStatus {
    let files: LogFile[] = [];
    try {
      files = this.listFiles();
    } catch {
      /* unreadable directory: report zero files */
    }
    return {
      enabled: true,
      dir: this.dir,
      currentFile: this.currentDay ? `decisions-${this.currentDay}.jsonl` : null,
      files: files.length,
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      maxTotalBytes: this.maxTotalBytes,
      eventsWritten: this.eventsWritten,
      eventsDropped: this.eventsDropped,
      lastWriteAt: this.lastWriteAt,
      lastError: this.lastError,
      paused: this.paused,
    };
  }

  /**
   * Last `tail` events of one day, newest last, optionally only one kind. Reads at most the last
   * 8 MB of the file. Returns null when that day has no file.
   */
  readTail(date: string, tail: number, kind?: string): { events: unknown[]; truncated: boolean; bytes: number } | null {
    const file = this.filePath(date);
    if (!file || !existsSync(/*turbopackIgnore: true*/ file)) return null;
    const size = statSync(/*turbopackIgnore: true*/ file).size;
    const window = Math.min(size, 8 * 1024 * 1024);
    const buffer = Buffer.alloc(window);
    const fd = openSync(/*turbopackIgnore: true*/ file, "r");
    try {
      readSync(fd, buffer, 0, window, size - window);
    } finally {
      closeSync(fd);
    }
    let text = buffer.toString("utf8");
    const cut = window < size;
    if (cut) text = text.slice(text.indexOf("\n") + 1);
    const events: unknown[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { kind?: string };
        if (!kind || parsed.kind === kind) events.push(parsed);
      } catch {
        /* a torn line from a crash is skipped */
      }
    }
    return { events: events.slice(-tail), truncated: cut, bytes: size };
  }

  /** Whole file as a stream, for download. Null when that day has no file. */
  stream(date: string): { stream: ReturnType<typeof createReadStream>; bytes: number } | null {
    const file = this.filePath(date);
    if (!file || !existsSync(/*turbopackIgnore: true*/ file)) return null;
    return { stream: createReadStream(/*turbopackIgnore: true*/ file), bytes: statSync(/*turbopackIgnore: true*/ file).size };
  }
}

/**
 * True for the file-backed log. Duck-typed on purpose: Next bundles each route separately, so the class
 * the singleton built is not `instanceof` the one a route imports.
 */
export function isFileDecisionLog(sink: DecisionSink): sink is FileDecisionLog {
  const candidate = sink as Partial<FileDecisionLog>;
  return typeof candidate.readTail === "function" && typeof candidate.listFiles === "function" && typeof candidate.stream === "function";
}
