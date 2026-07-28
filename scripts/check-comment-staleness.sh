#!/usr/bin/env bash
# Flags comments added on this branch whose phrasing dates them — the failure mode CLAUDE.md's
# "comments state current facts" rule exists to prevent. Advisory: reports, never blocks.
#
# Catches only what is greppable. Comments that duplicate a rule stated elsewhere, or that
# justify code against unbuilt work, still need a human read.

set -uo pipefail

root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$root" || exit 0

# Base of the current branch. On the default branch itself there is nothing to compare, so the
# diff is empty and the hook stays quiet.
base=$(git merge-base HEAD master 2>/dev/null) || exit 0

# Added lines, committed on this branch or still in the working tree. Markdown is excluded:
# plan docs in plans/ exist to record how a change came about, and '#' headings would read as
# comment markers.
hits=$(
	git diff "$base" -- . ':(exclude)*.md' 2>/dev/null |
		grep -E '^\+' |
		grep -vE '^\+\+\+' |
		grep -E '^\+[[:space:]]*(//|#|--|\*|/\*|""")' |
		grep -inE '(so far|used to|previously|formerly|no longer|originally|now that|stage [0-9])' ||
		true
)

[ -z "$hits" ] && exit 0

count=$(printf '%s\n' "$hits" | wc -l | tr -d ' ')
jq -n --arg hits "$hits" --arg count "$count" '{
  systemMessage: ("\($count) added comment(s) use dated phrasing — see hook output."),
  hookSpecificOutput: {
    hookEventName: "Stop",
    additionalContext: (
      "Comments added on this branch use phrasing that dates them, which CLAUDE.md forbids " +
      "(\"comments state current facts, not project history\"). Review each and either rewrite " +
      "it as a present-tense fact or delete it:\n\n\($hits)"
    )
  }
}'
