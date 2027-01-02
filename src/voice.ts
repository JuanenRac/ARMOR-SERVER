/**
 * Written and spoken commands: the console or the phone sends what the person said (already turned into text where they are), the voice gateway (ARMOR-VOICE-AI, a
 * small service on this machine that listens on the loopback address only) says which of its closed commands it is - and holds the two-turn confirmation of the
 * ones that change the security state - and this server carries out what was accepted, with the session of the person who spoke. The gateway decides; it never acts.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */

export const VOICE_LANGUAGES = ["en", "es", "de", "fr", "it", "ja", "zh", "pt"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

export type VoiceAnswer = {
  accepted: boolean;
  requires_confirmation?: boolean;
  intent?: string | null;
  outcome?: string;
  confirmation_token?: string;
  reason?: string;
  speech?: string;
  error?: string;
};

export type VoiceGateway = { url: string; token: string };

export class VoiceError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

const parseJson = (text: string | undefined): unknown => { try { return text === undefined ? undefined : JSON.parse(text); } catch { return undefined; } };

/** The text of a gateway's answer, read as it arrives and given up past `maxBytes` (a gateway that does not stop is not held in memory); undefined when it was too long. */
export async function readCapped(reply: Response, maxBytes: number): Promise<string | undefined> {
  const declared = Number(reply.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { void reply.body?.cancel().catch(() => undefined); return undefined; }
  if (!reply.body) return "";
  const reader = reply.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { void reader.cancel().catch(() => undefined); return undefined; }
      chunks.push(value);
    }
  } catch { return undefined; }
  return Buffer.concat(chunks).toString("utf8");
}

/** Asks the gateway about one phrase; `policy` is the silence rule the gateway applies (it falls back to the strictest value if it does not understand it). Its refusals keep their meaning (a phrase that is not a command is an answer, not an error). */
export async function askVoice(gateway: VoiceGateway, request: { text: string; language?: string; confirmation?: string; subject?: string; policy?: { silence_confirmation: string }; /** The PIN that silencing by voice asks for in the `pin` mode (not the PIN of the signed-in user). */ pin?: string }): Promise<VoiceAnswer> {
  let reply: Response;
  try {
    reply = await fetch(`${gateway.url.replace(/\/$/, "")}/v1/command`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Armor-Voice-Token": gateway.token }, body: JSON.stringify(request), signal: AbortSignal.timeout(5_000),
    });
  } catch { throw new VoiceError(503, "voice_not_answering"); }
  if (reply.status === 401) throw new VoiceError(503, "voice_refused_the_token");
  const answer = parseJson(await readCapped(reply, 256 * 1024)) as VoiceAnswer | undefined;
  if (!answer || typeof answer !== "object") throw new VoiceError(502, "voice_bad_answer");
  if (reply.status === 413) throw new VoiceError(422, "text_too_long");
  if (answer.error === "invalid request fields" || answer.error === "invalid request shape") throw new VoiceError(422, "invalid_request");
  if (!reply.ok) throw new VoiceError(502, "voice_bad_answer");
  return answer;
}

type Words = {
  armed: string; disarmed: string; modeArmed: string; modeDisarmed: string;
  /** "{0}" is the mode, "{1}" the active alarms, "{2}" the nodes online and "{3}" all the nodes. */
  status: string; silenced: string; noAlarms: string; pinRequired: string;
};

const WORDS: Record<VoiceLanguage, Words> = {
  en: { armed: "System armed.", disarmed: "System disarmed.", modeArmed: "armed", modeDisarmed: "disarmed", status: "The system is {0}. {1} active alarm(s). {2} of {3} node(s) online.", silenced: "{0} alarm(s) acknowledged. A siren that is sounding is not switched off by this.", noAlarms: "There are no active alarms.", pinRequired: "Disarming needs your PIN: do it on the screen." },
  es: { armed: "Sistema armado.", disarmed: "Sistema desarmado.", modeArmed: "armado", modeDisarmed: "desarmado", status: "El sistema está {0}. {1} alarma(s) activa(s). {2} de {3} nodo(s) en línea.", silenced: "{0} alarma(s) confirmada(s). Una sirena que esté sonando no se apaga con esto.", noAlarms: "No hay alarmas activas.", pinRequired: "Para desarmar hace falta tu PIN: hazlo en la pantalla." },
  de: { armed: "System scharfgeschaltet.", disarmed: "System entschärft.", modeArmed: "scharfgeschaltet", modeDisarmed: "entschärft", status: "Das System ist {0}. {1} aktive(r) Alarm(e). {2} von {3} Knoten online.", silenced: "{0} Alarm(e) quittiert. Eine Sirene, die gerade heult, wird dadurch nicht ausgeschaltet.", noAlarms: "Es gibt keine aktiven Alarme.", pinRequired: "Zum Entschärfen brauchst du deine PIN: mach es auf dem Bildschirm." },
  fr: { armed: "Système armé.", disarmed: "Système désarmé.", modeArmed: "armé", modeDisarmed: "désarmé", status: "Le système est {0}. {1} alarme(s) active(s). {2} nœud(s) sur {3} en ligne.", silenced: "{0} alarme(s) acquittée(s). Une sirène qui sonne n'est pas éteinte pour autant.", noAlarms: "Il n'y a aucune alarme active.", pinRequired: "Pour désarmer il faut votre PIN : faites-le sur l'écran." },
  it: { armed: "Sistema armato.", disarmed: "Sistema disarmato.", modeArmed: "armato", modeDisarmed: "disarmato", status: "Il sistema è {0}. {1} allarme/i attivo/i. {2} nodo/i su {3} online.", silenced: "{0} allarme/i confermato/i. Una sirena che suona non viene spenta da questo.", noAlarms: "Non ci sono allarmi attivi.", pinRequired: "Per disarmare serve il tuo PIN: fallo sullo schermo." },
  ja: { armed: "警備を開始しました。", disarmed: "警備を解除しました。", modeArmed: "警備中", modeDisarmed: "警備解除中", status: "システムは{0}です。有効なアラームは{1}件。オンラインのノードは{3}台中{2}台です。", silenced: "{0}件のアラームを確認しました。鳴っているサイレンはこれでは止まりません。", noAlarms: "有効なアラームはありません。", pinRequired: "解除には PIN が必要です。画面で操作してください。" },
  pt: { armed: "Sistema armado.", disarmed: "Sistema desarmado.", modeArmed: "armado", modeDisarmed: "desarmado", status: "O sistema está {0}. {1} alarme(s) ativo(s). {2} de {3} nó(s) online.", silenced: "{0} alarme(s) reconhecido(s). Uma sirene que esteja a tocar não se desliga com isto.", noAlarms: "Não há alarmes ativos.", pinRequired: "Para desarmar é preciso o seu PIN: faça-o no ecrã." },
  zh: { armed: "已布防。", disarmed: "已撤防。", modeArmed: "已布防", modeDisarmed: "已撤防", status: "系统{0}。有 {1} 个活动报警。{3} 个节点中有 {2} 个在线。", silenced: "已确认 {0} 个报警。正在响的警报器不会因此关闭。", noAlarms: "没有活动报警。", pinRequired: "撤防需要你的 PIN：请在屏幕上操作。" },
};

const fill = (text: string, ...values: Array<string | number>) => text.replace(/\{(\d+)\}/g, (_match, index: string) => String(values[Number(index)] ?? ""));

export const isVoiceLanguage = (value: unknown): value is VoiceLanguage => (VOICE_LANGUAGES as readonly unknown[]).includes(value);

/** What is said after a command has been carried out, in the language of the person. */
export function spokenResult(language: VoiceLanguage, result: { intent: "arm" | "disarm" | "pin_required" } | { intent: "status"; mode: "armed" | "disarmed"; alarms: number; online: number; nodes: number } | { intent: "silence"; acknowledged: number }): string {
  const words = WORDS[language];
  switch (result.intent) {
    case "arm": return words.armed;
    case "disarm": return words.disarmed;
    case "pin_required": return words.pinRequired;
    case "status": return fill(words.status, result.mode === "armed" ? words.modeArmed : words.modeDisarmed, result.alarms, result.online, result.nodes);
    case "silence": return result.acknowledged > 0 ? fill(words.silenced, result.acknowledged) : words.noAlarms;
  }
}

/** Asks the gateway to say a sentence out loud (`POST /v1/speak`): the answer is the samples of it, 16 kHz 16-bit mono PCM, or a VoiceError (the gateway has no speech engine, or does not answer). */
export async function speakVoice(gateway: VoiceGateway, request: { text: string; language: VoiceLanguage }, maxBytes: number): Promise<Buffer> {
  let reply: Response;
  try {
    reply = await fetch(`${gateway.url.replace(/\/$/, "")}/v1/speak`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Armor-Voice-Token": gateway.token }, body: JSON.stringify(request), signal: AbortSignal.timeout(20_000),
    });
  } catch { throw new VoiceError(503, "voice_not_answering"); }
  if (reply.status === 401) throw new VoiceError(503, "voice_refused_the_token");
  if (reply.status === 501) throw new VoiceError(503, "tts_unavailable");
  const answer = parseJson(await readCapped(reply, Math.ceil(maxBytes * 4 / 3) + 4096)) as { audio?: unknown } | undefined;
  if (!reply.ok || !answer || typeof answer.audio !== "string") throw new VoiceError(502, "voice_bad_answer");
  const samples = Buffer.from(answer.audio, "base64");
  if (samples.length === 0 || samples.length % 2 !== 0 || samples.length > maxBytes) throw new VoiceError(502, "voice_bad_answer");
  return samples;
}
