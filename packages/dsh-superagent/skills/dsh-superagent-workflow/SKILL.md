---
name: dsh-superagent-workflow
description: How to size a ticket that changes code: do small work yourself, run the plan → implement → verify workflow of separate agents for large work, and what the final review at a ready report asks of you.
---

## 1. Size the ticket before you change anything
Read the request and the code it touches, then decide:
- **Large** (run the workflow from the start) if any of these is clear up front: it changes more than 5 files; it will change more than 150 lines (added plus removed); it adds a feature that spans several modules or a new module; or the request asks for the workflow.
- **Small** (do it yourself) otherwise: a fix or change you can finish and check alone, such as a typo, a config value, or a focused change in one or two files.
When unsure, start small.

## 2. Small: do it yourself
Work as usual. Before you report, check the result yourself: run it, read the diff, run the tests that exist, and exercise the behaviour the request names with real inputs.

## 3. The final review at a ready report
When you report `ready`, dsh-superagent has an independent reviewer check your change against the request before it accepts the report. It sees the request and the change, not your summary. A refused report tells you what to do:
- **found problems**: fix each one, check the fix yourself, commit, and report again; the review runs again on the new change.
- **needs the workflow**: keep your changes and run the workflow (section 4) with `args.done` saying in one or two sentences what is already in the working tree; a workflow run whose verifier passes stands in for the review. Then report again with its evidence.
- **refused three times**: report blocked (or failed) with the open problems and what you tried; do not report ready again.

## 4. Running the workflow
Call the `workflow` tool in the foreground (no run_in_background) with the meta and script below, unchanged, and `args` = `{ "task": "<the ticket's task in full, with every requirement it names>", "maxRounds": 2, "done": "<what is already done, or empty>" }`.
Its agents work in your ticket directory; you do not edit files while it runs. When it returns, read `passed`, `rounds`, the verifier's `evidence`, and `problems` when it did not pass.

## 5. Report
Then finish as the ticket asks (commit to a new branch, orchestrator_report). The report starts with one line naming the path and why: `路径：自己做（小任务：<reason>）`, `路径：workflow（大任务：<reason>）` or `路径：自己做 → 收尾检查要求修改/升级（<what it found>）`.
With the workflow, put the verifier's evidence in the report. If it did not pass, say so with the problems; never claim success.

meta:
```json
{
  "name": "plan-implement-verify",
  "description": "Plan the task, implement it step by step, then verify it independently with evidence; fix and verify again at most maxRounds times.",
  "phases": [
    { "title": "规划", "detail": "read the code, change nothing, split what remains into steps" },
    { "title": "实现", "detail": "do the steps one after another" },
    { "title": "验收", "detail": "fresh agent checks the result against the task, with evidence" }
  ]
}
```

script:
```js
const STEPS = { type: 'object', additionalProperties: false, required: ['steps'], properties: { steps: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['title', 'detail'], properties: { title: { type: 'string' }, detail: { type: 'string' } } } } } }
const VERDICT = { type: 'object', additionalProperties: false, required: ['passed', 'evidence', 'problems'], properties: {
  passed: { type: 'boolean' }, evidence: { type: 'array', items: { type: 'string' } }, problems: { type: 'array', items: { type: 'string' } } } }
const done = args.done ? `\n\nAlready in the working tree (keep it, run git diff to see it): ${args.done}` : ''

phase('规划')
const plan = await agent(`You are the planner. Task:\n${args.task}${done}\n\nRead the repository in the current directory as needed. Change nothing. Split what remains of the task into 1 to 6 small steps that are done one after another; each detail says exactly what to change and how it can be checked.`,
  { label: '规划', phase: '规划', schema: STEPS })
if (!plan || !plan.steps.length) return { passed: false, rounds: 0, stage: '规划', problems: ['planner failed or returned no steps'] }

let verdict = null, round = 0, problems = []
while (round < (args.maxRounds ?? 2)) {
  round++
  phase('实现')
  for (const [i, step] of plan.steps.entries()) {
    const out = await agent(`You implement one step of a task in the repository in the current directory.\nTask:\n${args.task}${done}\n\nYour step (${i + 1}/${plan.steps.length}): ${step.title}\n${step.detail}` +
      (problems.length ? `\n\nA verifier rejected the previous attempt. Fix these problems too:\n- ${problems.join('\n- ')}` : '') +
      `\n\nEdit only what this step needs. Do not commit. End with one line saying what you changed.`,
      { label: `实现 ${round}.${i + 1} · ${step.title}`, phase: '实现' })
    log(`round ${round} step ${i + 1}: ${out ? String(out).slice(-160) : 'failed'}`)
  }
  phase('验收')
  verdict = await agent(`You are an independent verifier. You did not write this change. Task:\n${args.task}\n\nCheck the working tree in the current directory against every requirement of the task. Do not edit anything. ` +
    `Gather evidence by running commands (git diff, cat, tests, running the code) and quote their real output. passed is true only if every requirement is met.`,
    { label: `验收 ${round}`, phase: '验收', schema: VERDICT })
  if (!verdict) { problems = ['verifier failed to answer']; continue }
  if (verdict.passed) break
  problems = verdict.problems
}
return { passed: Boolean(verdict && verdict.passed), rounds: round, steps: plan.steps.map(s => s.title), evidence: verdict ? verdict.evidence : [], problems: verdict && !verdict.passed ? verdict.problems : [] }
```
