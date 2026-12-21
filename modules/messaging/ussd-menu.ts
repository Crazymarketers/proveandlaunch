/**
 * USSD menus as a business writes them, and how a dial walks one (BetaSMS spec phase 5d). No imports, so the editor's
 * "Try it" box in the browser walks a menu exactly as the server answers a real dial.
 *
 * A menu is written as screens separated by blank lines. Each screen starts with its name in brackets; the first is
 * where a dial starts. Then its text, then either numbered choices ("1. Prices -> prices"), a question that waits for
 * a typed answer ("? -> thanks"), or nothing, which ends the session:
 *
 *     [start]
 *     Welcome to Acme
 *     1. Prices -> prices
 *     2. Leave a message -> msg
 *
 *     [msg]
 *     Type your message
 *     ? -> thanks
 *
 *     [thanks]
 *     Thanks, we will call you back.
 */

/** Most characters on one USSD screen (networks cut longer ones; 182 is the GSM limit). */
export const USSD_SCREEN_MAX = 182;
/** Most screens in a menu. */
export const USSD_SCREENS_MAX = 50;
/** Most steps one dial may take: a guard against loops, and networks end sessions long before this anyway. */
export const USSD_STEPS_MAX = 20;
/** Most characters a business may write for a whole menu. */
export const USSD_SOURCE_MAX = 10_000;

/** One screen: its text and what comes next. */
export type UssdScreen = { text: string; options: { label: string; to: string }[]; ask: string | null };
/** A parsed menu: screens by name, and the first. */
export type UssdMenu = { start: string; screens: Record<string, UssdScreen> };

const NAME = /^\[([a-z0-9_-]{1,30})\]$/i;
const OPTION = /^([1-9])\.\s*(.+?)\s*->\s*([a-z0-9_-]{1,30})$/i;
const ASK = /^\?\s*->\s*([a-z0-9_-]{1,30})$/i;

/** What a screen shows: its text, then its choices numbered. */
export function renderScreen(s: UssdScreen): string {
  return [s.text, ...s.options.map((o, i) => `${i + 1}. ${o.label}`)].filter(Boolean).join("\n");
}

/**
 * Reads a menu as written. Returns the menu, or the first problem in plain words with its line, so the editor can
 * point at it. Choices must be numbered 1, 2, 3… in order, every arrow must lead to a screen that exists, and every
 * screen must fit on a phone.
 */
export function parseUssdMenu(source: string): { ok: true; menu: UssdMenu } | { ok: false; error: string; line?: number } {
  if (source.length > USSD_SOURCE_MAX) return { ok: false, error: `Keep the menu under ${USSD_SOURCE_MAX.toLocaleString("en-GB")} characters.` };
  // No prototype, so a screen called "constructor" or "__proto__" is just a name (S-328).
  const screens: Record<string, UssdScreen> = Object.create(null);
  const order: string[] = [];
  let cur: string | null = null;
  let text: string[] = [];
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const close = () => { if (cur) screens[cur].text = text.join("\n").trim(); text = []; };
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    const at = i + 1;
    if (!line) continue;
    const name = NAME.exec(line);
    if (name) {
      close();
      cur = name[1].toLowerCase();
      if (Object.hasOwn(screens, cur)) return { ok: false, error: `There are two screens called [${cur}]. Give each its own name.`, line: at };
      screens[cur] = { text: "", options: [], ask: null };
      order.push(cur);
      continue;
    }
    if (!cur) return { ok: false, error: "Start with a screen name in brackets, like [start].", line: at };
    const s = screens[cur];
    const opt = OPTION.exec(line);
    const ask = ASK.exec(line);
    if (opt) {
      if (s.ask) return { ok: false, error: `Screen [${cur}] asks a question, so it can’t also have choices.`, line: at };
      if (Number(opt[1]) !== s.options.length + 1) return { ok: false, error: `Number the choices on [${cur}] 1, 2, 3 in order.`, line: at };
      s.options.push({ label: opt[2], to: opt[3].toLowerCase() });
    } else if (ask) {
      if (s.options.length || s.ask) return { ok: false, error: `Screen [${cur}] can have choices or one question, not both.`, line: at };
      s.ask = ask[1].toLowerCase();
    } else if (s.options.length || s.ask) {
      return { ok: false, error: `Put the text of [${cur}] before its choices or question.`, line: at };
    } else {
      text.push(line);
    }
  }
  close();
  if (!order.length) return { ok: false, error: "Write at least one screen, starting with a name in brackets, like [start]." };
  if (order.length > USSD_SCREENS_MAX) return { ok: false, error: `Use at most ${USSD_SCREENS_MAX} screens.` };
  for (const id of order) {
    const s = screens[id];
    if (!s.text) return { ok: false, error: `Screen [${id}] has no text.` };
    for (const to of [...s.options.map((o) => o.to), ...(s.ask ? [s.ask] : [])])
      if (!Object.hasOwn(screens, to)) return { ok: false, error: `Screen [${id}] leads to [${to}], which doesn’t exist.` };
    if (renderScreen(s).length > USSD_SCREEN_MAX) return { ok: false, error: `Screen [${id}] is too long for a phone: keep it under ${USSD_SCREEN_MAX} characters with its choices.` };
  }
  return { ok: true, menu: { start: order[0], screens } };
}

/** The answer to one step of a dial: keep the session open (CON) or end it (END), and any answer typed on the way. */
export type UssdStep = { kind: "CON" | "END"; text: string; screen: string; answers: { screen: string; answer: string }[] };

/**
 * Walks a menu along what the person has pressed so far ("1*2", "" on the first request), as networks send it. A
 * choice that isn't on the screen ends the session with a plain message. Typed answers are returned so the caller
 * can keep the latest one; an answer that contains "*" is split by the network and can't be told apart.
 */
export function walkUssd(menu: UssdMenu, pressed: string): UssdStep {
  const inputs = pressed === "" ? [] : pressed.split("*");
  if (inputs.length > USSD_STEPS_MAX) return { kind: "END", text: "This session has gone on too long. Please dial again.", screen: menu.start, answers: [] };
  let at = menu.start;
  const answers: { screen: string; answer: string }[] = [];
  for (const input of inputs) {
    const s = menu.screens[at];
    if (s.ask) { answers.push({ screen: at, answer: input.slice(0, 160) }); at = s.ask; continue; }
    const n = /^[1-9]$/.test(input) ? Number(input) : 0;
    if (!n || n > s.options.length) return { kind: "END", text: "That choice isn’t on the menu. Please dial again.", screen: at, answers };
    at = s.options[n - 1].to;
  }
  const s = menu.screens[at];
  return { kind: s.options.length || s.ask ? "CON" : "END", text: renderScreen(s), screen: at, answers };
}
