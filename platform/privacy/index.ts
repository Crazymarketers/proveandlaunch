/**
 * Privacy module public surface: the shared opt-out list, deletion requests with a 30-day deadline, and subject
 * hashing. Other modules import from here, never from the files behind it.
 */

export {
  optOutList, addOptOut, removeOptOut, deletionRequests, logDeletionRequest, completeDeletion, cancelDeletion, myDeletionRequests, requestDeletion,
  publicOptOut, checkDeadlines, CHANNEL_LABEL, SOURCE_LABEL, WARN_DAYS, DEADLINE_DAYS,
  type Meta, type Result, type OptOut, type DeletionRequest, type OwnRequest,
} from "./commands";
export { isOptedOut, isOptedOutHashed, optedOutAmong, optedOutPeople, recordOptOut } from "./optouts";
export { hashSubject, isEmail, normalizeEmail, maskPhone } from "./subject";
export { registerEraser, missingErasers, REQUIRED_ERASERS, type Eraser, type Erased, type EraserName } from "./erasers";
