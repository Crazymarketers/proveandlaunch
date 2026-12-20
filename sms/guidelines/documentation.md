# Documentation

Adds to section 5 of `docs/products/shared-rules.md` (explain why).

1. **Every file** starts with a comment saying what it is for and why it is separate. **Every public class and
   function** has a KDoc/TSDoc comment that says why it exists: the rule, the decision, or the problem it prevents.
2. **Numbers get a source.** A limit, timeout or size says where it came from (the SMPP spec, a partner's limit, a
   measured test, a decision by the owner).
3. **Status codes are one table.** `sms/gateway/README.md` lists every code a customer can get, over SMPP and HTTP,
   with a plain meaning and what to do. A new code is added there in the same pull request.
4. **Design stays true.** A change to how queuing, routing, billing or data works updates `sms/design/` in the same
   pull request.
5. **Customer docs** (later, for the Developers tab) are written in plain words, with working examples, and never
   name a partner.
6. **History.** Every feature change adds a line to the History table in `docs/products/marketing/GUIDELINES.md`.
7. **Decisions** that are hard to undo get a record in `docs/decisions/`.
8. **The repository is public.** No partner names, prices, partner contracts, customer names, real numbers or the
   person's current platform details go in the repo. Those stay in the project files.
