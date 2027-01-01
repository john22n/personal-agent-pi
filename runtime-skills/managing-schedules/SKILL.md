---
name: managing-schedules
description: "Proposes an in-app reminder or daily brief when the owner asks to schedule one."
metadata:
  version: "1.1.0"
---

Clarify the start date, local time, IANA time zone and recurrence before calling schedules_propose. Briefs run daily. For edits or cancellations, direct the owner to the existing schedule instead of proposing a duplicate. Report the saved timing from the tool result, since the owner can edit the proposal before approval. A saved schedule is not a delivery receipt.
