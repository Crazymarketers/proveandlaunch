/**
 * Public face of the voice module (our own voice network). Other modules and pages import from here, never from the
 * schema directly. Step 1 holds the network's data and console; the servers, rating and the call center follow.
 */
export * as VoiceCommands from "./commands";
export { businessLimits, type Limits } from "./network";
export { formatMoney, parseMoney } from "./money";
export { consoleView, type VoiceConsole } from "./console";
