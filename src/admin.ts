/**
 * The way to the admin agent. This server runs as an unprivileged user, with no sudo and a read-only system, on purpose; what an administrator
 * still needs from Studio - restart a service, edit its settings, add the MQTT account of a new node - is done by a small separate program
 * (ARMOR-DEVOPS/scripts/armor_admin_agent.py) that listens on a Unix socket and can do only a closed list of things. This file is its client:
 * one request at a time over that socket, with the shared token, and nothing else.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import http from "node:http";

export type AdminReply = { status: number; body: Record<string, unknown> };
/** `headers` are extra headers for the one request (the second secret of the admin agent, when its owner locked the broker rules and the env files: it is given by the person at the console and never kept here). */
export type AdminTransport = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<AdminReply>;

/** The agent as the server uses it: `available` is false when it is not configured or does not answer. */
export type AdminAgent = { request: AdminTransport };

/** Requests over the agent's Unix socket. A restart or an account change can take a few seconds, so the limit is generous. */
export function unixTransport(socketPath: string, token: string, timeoutMs = 70_000, tokenHeader = "X-Armor-Admin-Token"): AdminTransport {
  return (method, path, body, headers) => new Promise<AdminReply>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request({
      socketPath, method, path, timeout: timeoutMs,
      headers: { ...(headers ?? {}), [tokenHeader]: token, "Content-Type": "application/json", ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => {
        try { resolve({ status: response.statusCode ?? 502, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> }); }
        catch { resolve({ status: 502, body: { error: "bad_answer" } }); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

export const MASK = "********";
const SECRET_KEY = /(PASSWORD|SECRET|TOKEN|KEY|PASS|WEBHOOK_ID)/i;

/** Everything between `://` and the last `@` before the next address of the value: the login, whatever characters it has. */
const AUTHORITY = /:\/\/((?:(?!:\/\/)\S)*)@/g;

/** How a login is shown, or null when what stands before the `@` is not a login (the path of an address). */
const hiddenAuthority = (login: string): string | null => login.includes(":") ? `${login.split(":", 1)[0]}:***` : !login || /[/?#]/.test(login) ? null : "***";

/** An address that carries a login (mqtt://user:secret@host, https://token@host/, https://host/hook?token=...) without the secret; any other value as it is. */
export const hideLogin = (value: string): string => value
  .replace(AUTHORITY, (whole: string, login: string) => { const hidden = hiddenAuthority(login); return hidden === null ? whole : `://${hidden}@`; })
  .replace(/([?&](?:token|key|secret|password|pass)=)[^&\s]+/gi, "$1***");

/** An address that was shown with its login hidden and then edited around it (another host, say) gets the hidden parts back from the address it was. */
const restoreLogin = (edited: string, before: string): string => {
  const logins = [...before.matchAll(AUTHORITY)].map(found => found[1]).filter(login => hiddenAuthority(login) !== null);
  const used = new Set<number>();
  let out = edited.replace(AUTHORITY, (whole: string, shown: string) => {
    if (shown !== "***" && !shown.endsWith(":***")) return whole;
    // the one of the same user name first, each original only once
    const index = logins.findIndex((login, at) => !used.has(at) && hiddenAuthority(login) === shown);
    if (index < 0) return whole;
    used.add(index);
    return `://${logins[index]}@`;
  });
  out = out.replace(/([?&])(token|key|secret|password|pass)=\*\*\*/gi, (whole, lead: string, name: string) => {
    const original = new RegExp(`[?&]${name}=([^&\\s]+)`, "i").exec(before)?.[1];
    return original === undefined ? whole : `${lead}${name}=${original}`;
  });
  return out;
};

/** One line that names a value (`KEY=value`, also behind `export`, commented out or with spaces around the `=`; a Windows line end is kept apart, so it can neither hide a secret from the rule nor be lost). The rules and the vectors are ARMOR-COMMON's env_masking.json, which the maintenance agent follows too. */
const ENV_LINE = /^(\s*(?:#+[ \t]*)?(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=[ \t]*)(.*?)(\r?)$/;

/** The text of an environment file with the value of every secret replaced by a mask: an administrator sees which exist, never what they are. The agent hides them first; this pass changes nothing on what it already hid. */
export function maskEnv(content: string): string {
  return content.split("\n").map(line => {
    const match = ENV_LINE.exec(line);
    if (!match || match[4] === "") return line;
    const [, lead, key, equals, value, ending] = match;
    // an address that carries a login keeps its shape without the secret
    const shown = SECRET_KEY.test(key) ? MASK : hideLogin(value);
    return shown === value ? line : `${lead}${key}${equals}${shown}${ending}`;
  }).join("\n");
}

/** What was edited, with every masked line given back the value it had; a mask for a key that is not in the file any more is refused. */
export function unmaskEnv(edited: string, current: string): { content: string } | { missing: string } {
  const live = new Map<string, string>();
  const commented = new Map<string, string[]>();   // the commented-out lines of a name, in the order of the file
  for (const line of current.split("\n")) {
    const match = ENV_LINE.exec(line);
    if (!match) continue;
    if (match[1].includes("#")) commented.set(match[2], [...(commented.get(match[2]) ?? []), match[4]]);
    else live.set(match[2], match[4]);
  }
  let missing = "";
  const seen = new Map<string, number>();
  const content = edited.split("\n").map(line => {
    const match = ENV_LINE.exec(line);
    if (!match) return line;
    const [, lead, key, equals, value, ending] = match;
    let before = live.get(key);
    if (lead.includes("#")) {
      const earlier = commented.get(key);
      const index = seen.get(key) ?? 0;
      seen.set(key, index + 1);
      if (earlier) before = earlier[Math.min(index, earlier.length - 1)];
    } else before ??= commented.get(key)?.[0];   // a line that was commented out and is put back
    // an address whose login was hidden and was not touched goes back as it was
    if (value !== MASK && before !== undefined && hideLogin(before) !== before && value.includes("***")) return `${lead}${key}${equals}${restoreLogin(value, before)}${ending}`;
    if (value !== MASK) return line;
    if (before === undefined) { missing = key; return line; }
    return `${lead}${key}${equals}${before}${ending}`;
  }).join("\n");
  return missing ? { missing } : { content };
}
