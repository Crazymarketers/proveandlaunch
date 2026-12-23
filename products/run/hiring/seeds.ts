/**
 * Starter role templates (Hiring pack H2): dental assistant, registered nurse, HVAC technician and sales closer. A
 * business copies one into its own templates (products/run/hiring createTemplate) and edits it there; these constants are
 * never changed by a business. Every seed is checked against TemplateSpec at import, and by products/run/tests/hiring/rules.test.ts.
 */
import { TemplateSpec, type Spec } from "./spec";

const r = (one: string, three: string, five: string) => ({ "1": one, "3": three, "5": five });

const SEEDS = {
  dental_assistant: {
    roleName: "Dental assistant",
    summary: "Chairside assistant for a general dental practice: patient prep, instruments, X-rays and charting.",
    questions: [
      { id: "chairside", text: "Walk me through how you get a room and a patient ready for a filling.", followUps: ["Which instruments do you lay out?", "How do you keep the room sterile between patients?"], weight: 30,
        rubric: r("Vague, misses sterilisation", "Covers setup and sterilisation in general terms", "Clear step-by-step setup, sterilisation and patient comfort") },
      { id: "xrays", text: "How often do you take X-rays, and which kinds are you comfortable with?", followUps: ["What do you do if an image is blurry?"], weight: 25,
        rubric: r("Rarely or never", "Bitewings regularly", "Bitewings, periapicals and panoramics with safety steps") },
      { id: "software", text: "Which practice software have you used for charting and scheduling?", followUps: ["What did you use it for day to day?"], weight: 15,
        rubric: r("None", "One system, basic use", "Charting, scheduling and notes in one or more systems") },
      { id: "anxious_patient", text: "Tell me about a time you helped a nervous patient through a visit.", followUps: ["What did you say to them?"], weight: 20,
        rubric: r("No example", "General example", "Specific example with what they did and the result") },
      { id: "availability", text: "Which days and hours can you work?", followUps: [], weight: 10,
        rubric: r("Doesn't fit the schedule", "Fits most of it", "Fits the whole schedule") },
    ],
    knockouts: [
      { id: "radiography", label: "Can legally take dental X-rays in this state", field: "radiography_certified", op: "is_true" },
      { id: "cpr", label: "Current CPR / BLS certification", field: "bls_current", op: "is_true" },
    ],
    requiredCredentials: [{ kind: "exclusion", label: "Not on a federal exclusion list" }],
    thresholds: { advance: 75, borderlineBand: 5 },
    languages: ["en", "es"],
    voice: { tone: "Warm, plain and brief, like a friendly office manager." },
  },
  registered_nurse: {
    roleName: "Registered nurse, labor and delivery",
    summary: "RN for a labor and delivery unit, night shift.",
    questions: [
      { id: "ld_experience", text: "Tell me about your labor and delivery experience.", followUps: ["How many births have you supported in the last year?", "Which unit size?"], weight: 30,
        rubric: r("Little or none", "Some L&D work, general description", "Two or more years with specific cases and responsibilities") },
      { id: "emergency", text: "Describe a delivery that turned into an emergency. What did you do?", followUps: ["Who did you call, and when?"], weight: 30,
        rubric: r("No example or unsafe steps", "Reasonable steps, few specifics", "Clear, safe escalation with specifics and outcome") },
      { id: "nrp_use", text: "When did you last use your NRP skills?", followUps: ["What happened?"], weight: 15,
        rubric: r("Never used", "Used once or in drills", "Used in practice and kept current") },
      { id: "charting", text: "Which charting systems have you used?", followUps: [], weight: 10,
        rubric: r("None", "One system", "Several systems, comfortable with fetal monitoring documentation") },
      { id: "teamwork", text: "How do you hand over a patient at the end of a night shift?", followUps: ["What do you never leave out?"], weight: 15,
        rubric: r("Unstructured", "Covers the basics", "Structured handover (for example SBAR) with safety checks") },
    ],
    knockouts: [
      { id: "license_active", label: "Active registered nurse licence", field: "license_active", op: "is_true" },
      { id: "nrp", label: "NRP certification", field: "nrp_certified", op: "is_true" },
      { id: "years_ld", label: "At least 2 years of labor and delivery experience", field: "years_ld", op: "gte", value: 2 },
      { id: "nights", label: "Available for night shifts", field: "night_shift", op: "is_true" },
    ],
    requiredCredentials: [
      { kind: "nursing_license", label: "Registered nurse licence", state: "CA" },
      { kind: "exclusion", label: "Not on a federal exclusion list" },
    ],
    thresholds: { advance: 80, borderlineBand: 5 },
    languages: ["en"],
    voice: { tone: "Calm, respectful and clinical." },
  },
  hvac_technician: {
    roleName: "HVAC technician",
    summary: "Residential service technician: diagnostics, repairs and maintenance visits.",
    questions: [
      { id: "diagnostics", text: "A customer's AC is running but not cooling. How do you find the cause?", followUps: ["What do you check first?"], weight: 35,
        rubric: r("Guesses", "Reasonable checks, out of order", "Systematic checks from airflow to refrigerant to electrical") },
      { id: "equipment", text: "Which brands and system types have you serviced?", followUps: ["Heat pumps?"], weight: 20,
        rubric: r("Very few", "Common split systems", "Wide range including heat pumps and furnaces") },
      { id: "customer", text: "How do you explain a costly repair to a homeowner?", followUps: ["What if they say no?"], weight: 20,
        rubric: r("Pushy or unclear", "Explains the repair", "Explains options, prices and risks plainly, respects the decision") },
      { id: "safety", text: "What safety steps do you take before working on a unit?", followUps: [], weight: 15,
        rubric: r("None named", "Some steps", "Lockout, testing and protective equipment every time") },
      { id: "on_call", text: "Can you take on-call shifts?", followUps: [], weight: 10,
        rubric: r("No", "Sometimes", "Yes, regularly") },
    ],
    knockouts: [
      { id: "epa608", label: "EPA Section 608 certification", field: "epa_608", op: "is_true" },
      { id: "license", label: "Valid driver's licence", field: "drivers_license", op: "is_true" },
    ],
    requiredCredentials: [{ kind: "contractor_license", label: "State HVAC licence where the state requires one" }],
    thresholds: { advance: 70, borderlineBand: 5 },
    languages: ["en", "es"],
    voice: { tone: "Friendly and practical." },
  },
  sales_closer: {
    roleName: "Sales closer",
    summary: "Closes booked sales calls for a services business; commission-based.",
    questions: [
      { id: "track_record", text: "What did you close last quarter, and against what target?", followUps: ["What was the average deal size?"], weight: 30,
        rubric: r("No numbers", "Numbers without context", "Clear numbers against target, with deal size") },
      { id: "objection", text: "A prospect says it's too expensive. What do you say next?", followUps: ["And if they still hesitate?"], weight: 25,
        rubric: r("Discounts straight away", "Some value framing", "Finds the real objection, ties price to outcome, no pressure") },
      { id: "process", text: "How do you prepare for a booked call?", followUps: [], weight: 15,
        rubric: r("Doesn't prepare", "Light research", "Researches, plans questions and next steps") },
      { id: "crm", text: "How do you keep your pipeline up to date?", followUps: ["Which tools?"], weight: 15,
        rubric: r("Doesn't", "Sometimes", "Same day, every call, with next steps") },
      { id: "commission", text: "How do you feel about a commission-heavy plan?", followUps: [], weight: 15,
        rubric: r("Not comfortable", "Open to it", "Has thrived on commission before") },
    ],
    knockouts: [
      { id: "experience", label: "At least 1 year closing sales", field: "years_closing", op: "gte", value: 1 },
      { id: "hours", label: "Can work the booked-call hours", field: "hours_ok", op: "is_true" },
    ],
    requiredCredentials: [],
    thresholds: { advance: 70, borderlineBand: 5 },
    languages: ["en"],
    voice: { tone: "Direct, upbeat and respectful of their time." },
  },
} satisfies Record<string, unknown>;

/** The starter template keys. */
export type SeedKey = keyof typeof SEEDS;
/** Every starter template, already checked. */
export const SEED_TEMPLATES: Record<SeedKey, Spec> = Object.fromEntries(
  Object.entries(SEEDS).map(([k, v]) => [k, TemplateSpec.parse(v)])) as Record<SeedKey, Spec>;
/** A fresh copy of one starter template, safe to change. */
export const seedSpec = (key: SeedKey): Spec => structuredClone(SEED_TEMPLATES[key]);
