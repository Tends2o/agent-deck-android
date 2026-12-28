---
description: Compare the finished change with its spec, with fresh eyes and read-only
argument-hint: "[spec file or what was asked for]"
disable-model-invocation: true
context: fork
agent: deck:reviewer
background: false
effort: high
---

What was asked for: $ARGUMENTS

Changed files:

!`git status --short 2>/dev/null | head -80`

Changes to tracked files (cut after 100 KB):

!`git diff HEAD --no-color --no-ext-diff 2>/dev/null | head -c 100000`
