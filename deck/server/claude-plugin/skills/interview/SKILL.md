---
description: Clarify a task in a few tappable questions, then write a one-screen spec
argument-hint: "[what you want to build]"
disable-model-invocation: true
effort: high
---

The person wants: $ARGUMENTS

They are on a phone and answer by tapping. Find out what you can from the project first, and ask only what it cannot tell you: decisions that change the result, and things that are easy to overlook.

Ask with AskUserQuestion, up to four related questions at a time. Say what each option means for the result and put the one you recommend first. Stop asking once you could make the remaining choices well yourself.

Then write the spec to `specs/<short-name>.md`:

- the goal and the reason behind it
- what is included, and what is deliberately left out
- the decisions taken
- **Done when**: checks that command output, a test or a screenshot can prove

Keep it to about one screen, in the person's language. Building starts later from this file, in a conversation that has not seen this one, so the spec has to stand on its own.
