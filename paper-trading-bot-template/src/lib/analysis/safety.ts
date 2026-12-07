import {
  LIMITS,
  REQUIRED_SAFETY,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  type Limits,
} from "@/lib/config";
import type { SafetyCheck } from "@/lib/domain";

const DANGER_LEVELS = new Set(["danger", "error", "critical"]);

export function parseMintAuthorities(
  base64Data: string,
): { mintRevoked: boolean; freezeRevoked: boolean } | null {
  const buffer = Buffer.from(base64Data, "base64");
  if (buffer.length < 82) return null;
  const mintOption = buffer.readUInt32LE(0);
  const freezeOption = buffer.readUInt32LE(46);
  if ((mintOption !== 0 && mintOption !== 1) || (freezeOption !== 0 && freezeOption !== 1)) {
    return null;
  }
  return { mintRevoked: mintOption === 0, freezeRevoked: freezeOption === 0 };
}

export function checksFromMintAccount(
  rpcOk: boolean,
  value: { owner: string; dataBase64: string } | null,
): SafetyCheck[] {
  if (!rpcOk) {
    const detail = "no data: rpc mint account unavailable";
    return [
      { name: "mint_authority_revoked", status: "unverified", detail },
      { name: "freeze_authority_revoked", status: "unverified", detail },
      { name: "spl_mint_program", status: "unverified", detail },
    ];
  }
  if (!value) {
    const detail = "mint account not found";
    return [
      { name: "mint_authority_revoked", status: "fail", detail },
      { name: "freeze_authority_revoked", status: "fail", detail },
      { name: "spl_mint_program", status: "fail", detail },
    ];
  }
  const programOk = value.owner === TOKEN_PROGRAM || value.owner === TOKEN_2022_PROGRAM;
  if (!programOk) {
    const detail = "account owner is not an SPL token program";
    return [
      { name: "mint_authority_revoked", status: "fail", detail },
      { name: "freeze_authority_revoked", status: "fail", detail },
      { name: "spl_mint_program", status: "fail", detail },
    ];
  }
  const parsed = parseMintAuthorities(value.dataBase64);
  if (!parsed) {
    const detail = "no data: mint account bytes could not be parsed";
    return [
      { name: "mint_authority_revoked", status: "unverified", detail },
      { name: "freeze_authority_revoked", status: "unverified", detail },
      { name: "spl_mint_program", status: "pass", detail: value.owner },
    ];
  }
  return [
    {
      name: "mint_authority_revoked",
      status: parsed.mintRevoked ? "pass" : "fail",
      detail: parsed.mintRevoked ? "mint authority is none" : "mint authority is set",
    },
    {
      name: "freeze_authority_revoked",
      status: parsed.freezeRevoked ? "pass" : "fail",
      detail: parsed.freezeRevoked ? "freeze authority is none" : "freeze authority is set",
    },
    { name: "spl_mint_program", status: "pass", detail: value.owner },
  ];
}

export function liquidityCheck(liquidityUsd: number | null, limits: Limits = LIMITS): SafetyCheck {
  if (liquidityUsd == null || !Number.isFinite(liquidityUsd)) {
    return { name: "liquidity_minimum", status: "unverified", detail: "no data: liquidity missing" };
  }
  if (liquidityUsd < limits.minLiquidityUsd) {
    return {
      name: "liquidity_minimum",
      status: "fail",
      detail: `liquidity ${liquidityUsd} is below ${limits.minLiquidityUsd}`,
    };
  }
  return { name: "liquidity_minimum", status: "pass", detail: `liquidity ${liquidityUsd}` };
}

function unverified(name: string, detail: string): SafetyCheck {
  return { name, status: "unverified", detail };
}

export function checksFromRugcheck(
  input: { full: unknown; summary: unknown },
  limits: Limits = LIMITS,
): SafetyCheck[] {
  const summary = asRecord(input.summary);
  const full = asRecord(input.full);
  return [
    holderCheck(full, limits),
    lpCheck(summary, limits),
    dangerCheck(summary, full),
    transferFeeCheck(full),
    ruggedCheck(full),
  ];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function holderCheck(full: Record<string, unknown> | null, limits: Limits): SafetyCheck {
  if (!full || !Array.isArray(full.topHolders) || full.topHolders.length === 0) {
    return unverified("holder_concentration", "no data: top holders missing");
  }
  let max = 0;
  for (const holder of full.topHolders) {
    const pct = asRecord(holder)?.pct;
    if (typeof pct !== "number" || !Number.isFinite(pct)) {
      return unverified("holder_concentration", "no data: holder pct missing");
    }
    max = Math.max(max, pct);
  }
  if (max > limits.maxTopHolderPct) {
    return {
      name: "holder_concentration",
      status: "fail",
      detail: `top holder ${max}% is above ${limits.maxTopHolderPct}%`,
    };
  }
  return { name: "holder_concentration", status: "pass", detail: `top holder ${max}%` };
}

function lpCheck(summary: Record<string, unknown> | null, limits: Limits): SafetyCheck {
  const pct = summary?.lpLockedPct;
  if (typeof pct !== "number" || !Number.isFinite(pct)) {
    return unverified("lp_status", "no data: lp lock percentage missing");
  }
  if (pct < limits.minLpLockedPct) {
    return {
      name: "lp_status",
      status: "fail",
      detail: `lp locked ${pct}% is below ${limits.minLpLockedPct}%`,
    };
  }
  return { name: "lp_status", status: "pass", detail: `lp locked ${pct}%` };
}

function dangerCheck(
  summary: Record<string, unknown> | null,
  full: Record<string, unknown> | null,
): SafetyCheck {
  const risks = Array.isArray(summary?.risks)
    ? summary.risks
    : Array.isArray(full?.risks)
      ? full.risks
      : null;
  if (!risks) {
    return unverified("rugcheck_danger", "no data: rugcheck risks missing");
  }
  const danger = risks.find((risk) => {
    const level = asRecord(risk)?.level;
    return typeof level === "string" && DANGER_LEVELS.has(level.toLowerCase());
  });
  if (danger) {
    const name = asRecord(danger)?.name;
    return {
      name: "rugcheck_danger",
      status: "fail",
      detail: `danger risk: ${typeof name === "string" ? name : "unnamed"}`,
    };
  }
  return { name: "rugcheck_danger", status: "pass", detail: "no danger-level rugcheck risk" };
}

function transferFeeCheck(full: Record<string, unknown> | null): SafetyCheck {
  const fee = asRecord(full?.transferFee);
  const pct = fee?.pct;
  if (!fee || typeof pct !== "number" || !Number.isFinite(pct)) {
    return unverified("transfer_fee", "no data: transfer fee missing");
  }
  if (pct !== 0) {
    return { name: "transfer_fee", status: "fail", detail: `transfer fee ${pct}%` };
  }
  return { name: "transfer_fee", status: "pass", detail: "transfer fee is zero" };
}

function ruggedCheck(full: Record<string, unknown> | null): SafetyCheck {
  if (!full || typeof full.rugged !== "boolean") {
    return unverified("not_flagged_rugged", "no data: rugged flag missing");
  }
  if (full.rugged) return { name: "not_flagged_rugged", status: "fail", detail: "token is flagged rugged" };
  return { name: "not_flagged_rugged", status: "pass", detail: "not flagged rugged" };
}

export function safetyPassed(checks: SafetyCheck[]): boolean {
  return REQUIRED_SAFETY.every((name) => checks.find((check) => check.name === name)?.status === "pass");
}

export function safetyComplete(checks: SafetyCheck[]): boolean {
  return REQUIRED_SAFETY.every((name) => {
    const status = checks.find((check) => check.name === name)?.status;
    return status === "pass" || status === "fail";
  });
}
