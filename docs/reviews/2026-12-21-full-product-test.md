# Full product test, 21 December 2026

Tested on a private copy of the newest version (main 25198ec5), with made-up data and demo partners. Nothing on the live
site was changed.

## Result

7 bugs found and fixed. Every automated test passes with the fixes (4,670 passed, 15 skipped, 0 failed), and type checks
and lint are clean. The fixes need the owner's yes to go live.

## What was tested

| Area | Result |
|---|---|
| Sign-in for 15 kinds of account | Pass |
| Every page for each account, computer and phone width, with an accessibility scan (about 1,300 page loads) | Pass after the fixes |
| Who can see what: each business role on all 44 console pages, staff on pages outside their role | All refused, as they should be |
| Pressing buttons as admin, owner, salesperson and reseller (693 buttons, 207 dialogs) | One crash, fixed (F-034) |
| Credits: add, second person approves, cancel | Pass |
| SMS: partner, route and price, sender name request and approval, cost check, send, allowance | Pass after F-036 |
| Reseller: move credits to a customer, prices, sign-up link opens | Pass |
| Sales: reveal an email, make a lead, log a call and its outcome | Pass |
| Research: focus group, approval, disclaimer, run to finished results | Pass after F-033 |
| AI agents: owner's Today and Agents pages | Pass |

## Bugs found

| No. | How bad | What went wrong |
|---|---|---|
| F-033 | Critical | Research and co-admin research got an error on every page of their workspace |
| F-034 | Major | Removing the monthly research budget ended in an error |
| F-035 | Major | Refreshed personas were never linked to what sales had heard |
| F-036 | Major | The SMS Send button counted numbers that would not be sent, and could start a campaign reaching nobody |
| F-037 | Minor | Sales floor and inbox slid sideways on a phone; some tables could not be scrolled by keyboard |
| F-038 | Minor | Limited staff saw the wrong message on console pages outside their role |
| F-039 | Minor | Undo did nothing for a credit waiting for a second person |

One automated test also failed now and then because the demo research engine is random. It now uses a fixed seed.

## Not tested

- Real delivery of texts, calls, emails, voice messages, bills and USSD. These use demo partners until real ones are connected.
- The SMS gateway itself was not run here. Its own 218 tests run in GitHub.
- Saving an address book group to the end. The form's checks work.
- Two buttons the button-press run could not reach: "Approve 0 selected" on Autopilot and "Interested" in the inbox.
- The signed-in live site.

## Known and unchanged

- Limited staff can still open Overview, health and security in the console (S-277).
- A salesperson sees the RingCentral name on their own Settings page, where they connect their own account.
