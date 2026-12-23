/**
 * Every change the super admin makes on the console (businesses, products, domains, partner keys, people,
 * price book, alerts). Each command checks the permission on the server with assertCan, runs in one platform
 * transaction and writes its audit entry in that same transaction, so a change and its record can't come apart.
 * Other modules' tables are reached only through their exported functions (rule 6).
 *
 * The commands live in ./commands/, one file per feature, so a fix to one can't disturb the others (review
 * 2026-12-20, finding F-102). This file keeps the one import path console pages already use.
 */
export * from "./commands/businesses";
export * from "./commands/credits";
export * from "./commands/resellers";
export * from "./commands/owners";
export * from "./commands/logins";
export * from "./commands/pricing";
export * from "./commands/partners";
export * from "./commands/queues";
export * from "./commands/routing";
export * from "./commands/research";
export * from "./commands/support-access";
export * from "./commands/security";
export * from "./commands/audit-export";
export { type Meta, type Result } from "./commands/common";
