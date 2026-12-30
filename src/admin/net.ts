import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

/** Нормализует IP: убирает скобки/zone-id, разворачивает IPv4-mapped IPv6. */
export function normalizeIp(raw: string | undefined | null): string {
  if (raw === undefined || raw === null) return "unknown";
  let ip = raw.trim();
  if (ip.length === 0) return "unknown";
  if (ip.startsWith("[")) {
    const end = ip.indexOf("]");
    if (end > 0) ip = ip.slice(1, end);
  }
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  if (ip.toLowerCase().startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    if (isIP(v4) === 4) return v4;
  }
  return ip.toLowerCase();
}

function ipv4ToBigInt(ip: string): bigint | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  let value = ip.toLowerCase();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  if (isIP(value) !== 6) return null;
  const lastColon = value.lastIndexOf(":");
  const tail = value.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToBigInt(tail);
    if (v4 === null) return null;
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] !== undefined && halves[0].length > 0 ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] !== undefined && halves[1].length > 0 ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return result;
}

function ipToFamilyValue(ip: string): { family: 4 | 6; value: bigint } | null {
  const normalized = normalizeIp(ip);
  if (isIP(normalized) === 4) {
    const value = ipv4ToBigInt(normalized);
    return value === null ? null : { family: 4, value };
  }
  if (isIP(normalized) === 6) {
    const value = ipv6ToBigInt(normalized);
    return value === null ? null : { family: 6, value };
  }
  return null;
}

/** Проверяет, входит ли IP в CIDR (IPv4/IPv6) или совпадает с одиночным IP. */
export function ipMatchesCidr(ip: string, cidr: string): boolean {
  const trimmed = cidr.trim();
  if (trimmed.length === 0) return false;
  const slash = trimmed.indexOf("/");
  const networkRaw = slash === -1 ? trimmed : trimmed.slice(0, slash);
  const network = ipToFamilyValue(networkRaw);
  const candidate = ipToFamilyValue(ip);
  if (network === null || candidate === null || network.family !== candidate.family) return false;
  const bits = network.family === 4 ? 32 : 128;
  let prefix = bits;
  if (slash !== -1) {
    if (!/^\d+$/.test(trimmed.slice(slash + 1))) return false;
    if (!/^\d+$/.test(trimmed.slice(slash + 1))) return false;
    const parsed = Number(trimmed.slice(slash + 1));
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > bits) return false;
    prefix = parsed;
  }
  if (prefix === 0) return true;
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
  return (network.value & mask) === (candidate.value & mask);
}

export function isTrustedProxy(ip: string, trustedProxies: readonly string[]): boolean {
  if (trustedProxies.length === 0) return false;
  const normalized = normalizeIp(ip);
  if (isIP(normalized) === 0) return false;
  return trustedProxies.some((entry) => ipMatchesCidr(normalized, entry));
}

/**
 * Реальный IP клиента. X-Forwarded-For учитывается только если соединение
 * пришло от доверенного reverse-proxy; адреса просматриваются справа налево.
 */
export function resolveClientIp(req: IncomingMessage, trustedProxies: readonly string[]): string {
  const remote = normalizeIp(req.socket.remoteAddress);
  if (!isTrustedProxy(remote, trustedProxies)) return remote;
  const header = req.headers["x-forwarded-for"];
  if (header === undefined) return remote;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const parts = raw
    .split(",")
    .map((part) => normalizeIp(part))
    .filter((part) => part.length > 0 && isIP(part) !== 0);
  if (parts.length === 0) return remote;
  let candidate = remote;
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if (part === undefined) continue;
    candidate = part;
    if (!isTrustedProxy(part, trustedProxies)) return part;
  }
  return candidate;
}

/** Проверяет, что запрос пришёл по HTTPS напрямую или через доверенный прокси. */
export function isHttpsRequest(
  req: IncomingMessage,
  directTls: boolean,
  trustedProxies: readonly string[],
): boolean {
  if (directTls) return true;
  const remote = normalizeIp(req.socket.remoteAddress);
  if (!isTrustedProxy(remote, trustedProxies)) return false;
  const header = req.headers["x-forwarded-proto"];
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return false;
  return value.trim().toLowerCase() === "https";
}
