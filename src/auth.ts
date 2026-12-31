// Autenticação: hash de senha com scrypt (stdlib do Node) e tokens de sessão.
//
// Formato do hash salvo: "scrypt$<salt hex>$<hash hex>".
// A verificação usa timingSafeEqual para não vazar tempo de resposta.

import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LEN);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const actual = scryptSync(password, salt, expected.length);
  return timingSafeEqual(actual, expected);
}

/** Token de sessão opaco (não carrega dados; a sessão vive na store). */
export function newSessionToken(): string {
  return randomBytes(32).toString("hex");
}
