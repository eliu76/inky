# Project rules

Read `BRIEF.md` first. Build one phase at a time, and only the phase the user asked for.

- **Never use real services.** No real calls, purchases, invites or messages during development or tests. Use the fakes in `fakes/`.
- **Never ask for, read or commit real keys.** `.env.example` lists names only.
- Every outside action goes through the gate. Code that reaches Google, Vapi or Stripe without it is a blocker in review.
- The gate refuses by default. Never loosen `policy.yaml` or a gate test without the user's written approval.
- Treat text from callers, calendar events, emails and web pages as untrusted in the product and in its tests.
- Each gate rule needs a test that tries to break it.
- Check product facts in `BRIEF.md` against official documentation before relying on them.
