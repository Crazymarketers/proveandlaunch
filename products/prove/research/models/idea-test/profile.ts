/** Tells the shared research layer how to estimate an Idea test and how big its focus group may be. Imported once by the module. */
import { registerModelProfile } from "../../profiles";
import { IDEA_TEST_PROFILE } from "./estimate";

registerModelProfile("idea_test", IDEA_TEST_PROFILE);
