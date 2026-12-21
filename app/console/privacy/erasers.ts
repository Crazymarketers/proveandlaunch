/**
 * Plugs every module's part of a deletion into the privacy module before the console uses it. Privacy can't import
 * these modules itself (that made an import loop, finding F-100), so the console, which sits above all of them, loads
 * them here. A deletion with one missing is refused before anything is deleted (modules/privacy/erasers.ts), and
 * tests/privacy/erasers.test.ts checks this file loads every module in REQUIRED_ERASERS.
 */
import "@/modules/sales/erase";
import "@/modules/integrations/erase";
import "@/modules/agents/erase";
