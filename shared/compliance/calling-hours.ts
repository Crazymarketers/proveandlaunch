/**
 * Calling hours (Rulebook 3, TCPA): calls only between 8am and 9pm in the recipient's local time. The time zone comes
 * from the number's area code. Where an area code spans two zones, or isn't known, the call must fit the window in
 * every zone it could be in, so we never call someone at 7am by guessing the wrong side of a line.
 */

export const START_HOUR = 8;
/** Last local hour (exclusive, 9pm) a prospect may be called. */
export const END_HOUR = 21;

const E = "America/New_York", C = "America/Chicago", M = "America/Denver", AZ = "America/Phoenix", P = "America/Los_Angeles",
  AK = "America/Anchorage", HI = "Pacific/Honolulu", PR = "America/Puerto_Rico";

const ZONES: [string, string][] = [
  [E, "201 202 203 207 212 215 216 220 223 227 229 231 234 239 240 248 252 260 267 269 272 276 283 301 302 304 305 313 315 317 321 324 326 330 332 336 339 347 351 352 363 380 386 401 404 407 410 412 413 419 423 434 436 440 443 445 463 470 472 475 478 484 502 508 513 516 517 518 540 551 561 567 570 571 574 582 585 586 603 606 607 609 610 614 616 617 624 631 640 645 646 656 667 678 679 680 681 689 703 704 706 716 717 718 724 727 728 732 734 740 743 754 757 762 765 770 771 772 774 781 786 802 803 804 810 813 814 821 826 828 835 838 839 843 845 848 854 856 857 859 860 862 863 864 865 878 904 908 910 912 914 917 919 929 934 937 941 943 947 948 954 959 973 978 980 984 989"],
  [C, "205 210 214 217 218 219 224 225 228 251 254 256 262 270 274 281 309 312 314 316 318 319 320 325 327 331 334 337 346 361 364 402 405 409 414 417 430 432 447 464 469 479 483 501 504 507 512 515 531 534 539 557 563 572 573 580 601 608 612 615 618 629 630 636 641 651 659 660 662 682 708 712 713 715 726 730 731 737 763 769 773 779 806 815 816 817 830 832 847 861 870 872 901 903 913 918 920 924 931 936 938 940 945 952 956 972 975 979 985"],
  [M, "303 307 385 406 435 505 575 719 720 801 915 970 983"],
  [AZ, "480 520 602 623 928"],
  [P, "206 209 213 253 279 310 323 341 350 360 369 408 415 424 425 442 458 503 509 510 530 559 562 564 619 626 628 650 657 661 669 702 707 714 725 747 760 775 805 818 820 840 858 909 916 925 949 951 971"],
  [AK, "907"], [HI, "808"], [PR, "787 939"],
];
/** Area codes split between two zones (part of a state on each side of the line). */
const SPLIT: Record<string, string[]> = {
  "850": [E, C], "448": [E, C], "812": [E, C], "930": [E, C], "906": [E, C],
  "308": [C, M], "605": [C, M], "620": [C, M], "785": [C, M], "701": [C, M],
  "208": [M, P], "986": [M, P], "541": [P, M],
};
const BY_CODE = new Map<string, string>();
for (const [zone, codes] of ZONES) for (const c of codes.split(" ")) if (/^\d{3}$/.test(c)) BY_CODE.set(c, zone);
/** Unknown area codes: every US zone from Eastern to Hawaii. */
export const ALL_US = [E, C, M, AZ, P, AK, HI];

/** The time zones a number could be in. North American numbers only (+1); anything else is every US zone. */
export function zonesFor(e164: string): string[] {
  const m = /^\+1(\d{3})\d{7}$/.exec(e164);
  if (!m) return ALL_US;
  return SPLIT[m[1]] ?? (BY_CODE.has(m[1]) ? [BY_CODE.get(m[1])!] : ALL_US);
}

function localHourMinute(at: Date, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0), m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h + m / 60;
}
const inWindow = (at: Date, zones: string[]) => zones.every((z) => { const h = localHourMinute(at, z); return h >= START_HOUR && h < END_HOUR; });

/** Whether a call is allowed now, the time zones considered, and when it next will be. */
export type CallingWindow = { allowed: boolean; zones: string[]; nextAllowedAt: Date | null };

/** Whether `at` is inside 8am–9pm for the number, and if not, the next quarter hour when it is (within two days). */
export function callingWindow(e164: string, at = new Date()): CallingWindow {
  const zones = zonesFor(e164);
  if (inWindow(at, zones)) return { allowed: true, zones, nextAllowedAt: null };
  const start = new Date(Math.ceil(at.getTime() / 900_000) * 900_000);
  for (let t = start.getTime(); t < at.getTime() + 2 * 86400_000; t += 900_000) if (inWindow(new Date(t), zones)) return { allowed: false, zones, nextAllowedAt: new Date(t) };
  return { allowed: false, zones, nextAllowedAt: null };
}

/** "8am–9pm Central" style label of the zone(s), for the rep. */
const SHORT: Record<string, string> = { [E]: "Eastern", [C]: "Central", [M]: "Mountain", [AZ]: "Arizona", [P]: "Pacific", [AK]: "Alaska", [HI]: "Hawaii", [PR]: "Atlantic" };
/** Names the zones for a message, like "Eastern and Central", or "every US time zone". */
export const zoneLabel = (zones: string[]) => (zones.length === ALL_US.length ? "every US time zone" : zones.map((z) => SHORT[z] ?? z).join(" and "));
