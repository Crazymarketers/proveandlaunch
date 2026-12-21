# Design quality (for when we build the SMS screens)

Screens are not being built yet (owner, 13 Dec 2026). When they are:

1. Keep the existing Prove and Launch design exactly: ink `#111`, lime `#D5F500`, off-white and the existing greys;
   Anton for headings, Inter for text, JetBrains Mono for numbers, codes and ids. No new colours or styles.
2. Start from the approved mockups in the project files (SMS screens folder); don't invent a new look.
3. Every screen has the five states (empty, loading, error, success, permission denied), one primary action, AA
   contrast, full keyboard access with a visible focus ring, and works at 375 px.
4. Numbers that matter (cost, parts, recipients per network) are shown before Send, in JetBrains Mono, right-aligned.
5. Businesses never see partner names. The console shows them only to the super admin.
6. Run the `design-guardian` agent after any screen change.
