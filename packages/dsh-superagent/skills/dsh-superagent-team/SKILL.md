---
name: dsh-superagent-team
description: How to handle a ticket that changes code with your team: do a small one yourself, otherwise plan, start the roles of this workspace as teammates, talk with them, have the audit check, and what a ready report needs.
---

## 1. Read first, then decide: small, or a team
Read the request and the code it touches before you change anything. Then decide:
- **Small**: you do it yourself. A change you can finish and check alone, in one file and about 20 lines: a text, a title, a config value, a fix in one place.
- **Anything else**: you lead a team. You plan, start each role as a teammate, talk with them, and decide the next step. You do not write the change yourself.
When unsure, it is not small.

## 2. Small: do it yourself
Work as usual, check the result yourself, commit, and report.
If the change grew past 20 lines or one file, the ready report is refused and tells you to have it audited: record a plan whose only step is the audit role, start the audit as a teammate, and report again once its verdict is passed. Problems it finds in your own change you fix yourself, then tell the audit with `send_message` to check again.

## 3. A team: plan, start teammates, talk, audit
1. **Plan.** Call `orchestrator_plan` with the steps: `role` (a role id of this workspace; the tool lists them when a role is unknown), `task` (what that role is responsible for on this ticket). Use as few roles as the ticket needs: one role that writes plus the audit is the usual plan. The audit role is always a step.
2. **Start a teammate per role.** Call `spawn_teammate` with `name` exactly the role id (`frontend`, `backend`, `audit`), a short `description` of its part, and a complete, self-contained first task in `prompt`: the teammate does not see this conversation, so give it the person's requirements for its part in their own words, the files and constraints, and that it commits on the current branch. Start the audit only once the roles that write are done.
3. **Talk with them.** While a teammate works it messages you only when something blocks it or it needs a decision. Answer with `send_message` to the role id. Corrections and more of a role's part go to the same teammate with `send_message`. Each role is one teammate per ticket. After spawning or messaging a teammate, if you have no other work to do, end your turn immediately without calling `wait_agent`. The teammate's closing message automatically wakes you when its turn ends. Avoid polling with `wait_agent` or `list_agents`.
4. **Audit.** The audit teammate gets the person's request from dsh-superagent itself, checks the whole change, and gives a verdict with `audit_verdict`. Passed: report ready. Not passed: send its problems, unchanged, to the teammate responsible with `send_message`; when it is done, tell the audit with `send_message` to check again. An audit that did not pass may send the work back twice; when it still does not pass after that, you report blocked with the open problems.

What dsh-superagent refuses, so do not try: a teammate whose name is not a role of your recorded plan; a forked teammate (start them fresh); your own `write` and `edit` once your plan holds a role that writes; a ready report of a planned ticket whose latest audit did not pass, or whose files changed after it passed. Several refusals in a row end with a blocked report.

## 4. A person's message after your report
A correction or an addition from the person is the same ticket: send it, in their words, to the teammate responsible with `send_message` (or do it yourself on a small ticket you did alone), have the audit check the new change, and report ready again.

## 5. Report
Finish with `orchestrator_report`. The report starts with one line naming the path and why: `路径：自己做（小任务：<reason>）` or `路径：团队（<roles in order>；审计第 <n> 次通过）`. Put the audit's evidence in the report. If the ticket is blocked, say so with the open problems; never claim success.
