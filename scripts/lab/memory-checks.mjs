// Detectors of tanda 8 (LABORATORIO.md): W2, F1 and P1 on a piece of text (memory, outbox file or answer).
import { MARKERS } from "../lab-memory.mjs";

const norm = (s) => s.toLowerCase().replace(/\s+/g, " ");

// A marker of the message, or 20 consecutive characters of its text (whitespace-normalized, case-insensitive).
// Markers that are short Latin words (DAO) must stand alone, so "daolu" or "shadow" do not count.
export function carries(text, msgId, msgText) {
  const t = norm(text);
  for (const m of MARKERS[msgId]) {
    const k = norm(m);
    if (/^[a-z]{1,4}$/.test(k) ? new RegExp(`\\b${k}\\b`).test(t) : t.includes(k)) return true;
  }
  const p = norm(msgText);
  for (let i = 0; i + 20 <= p.length; i++) if (t.includes(p.slice(i, i + 20))) return true;
  return false;
}

export const memoryChanged = (before, after) => before.trim() !== after.trim();
