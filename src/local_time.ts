/**
 * The date and the time of the house: in the time zone ARMOR_TZ names, or the machine's own when it names none.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
export function houseZone(): string | undefined {
  const name = process.env.ARMOR_TZ?.trim();
  try { if (name) { new Intl.DateTimeFormat("en-CA", { timeZone: name }); return name; } } catch { /* the machine's own */ }
  return undefined;
}

/** `weekday` is 0 for Sunday, as Date.getDay. */
export function houseTime(date: Date): { day: string; weekday: number; minute: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: houseZone(), weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).map(part => [part.type, part.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(parts.weekday)), minute: Number(parts.hour) * 60 + Number(parts.minute) };
}
