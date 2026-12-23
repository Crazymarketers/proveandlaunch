/**
 * The standard label shown wherever learning is shown.
 */

import { LEARNING_LABEL } from "@/products/prove/learning/labels";

/** The line shown wherever learning is shown: what the platform changes from real results, and what it doesn't. */
export function LearningLabel() {
  return <div className="notice syn" role="note"><span className="grow">{LEARNING_LABEL}</span></div>;
}
