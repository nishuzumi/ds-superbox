# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | A list joining each Source's live state, setup problems and 24-hour counts with its configuration summary, filterable by All / Enabled / Disabled. Each row opens the Source's page: a live status strip, then **Configuration** (the Source's settings card) and **Activity & diagnostics** (part health, filtered Triggers, dropped messages over Overview's 24-hour window, and the Source's save history) |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Eval, Execution, Public tunnels and Deployment. Each group includes its save history; Sources are configured on the Source page |

### Reading individual records

Source diagnostics show up to 10 recent arrivals that passed filtering and up to 10 filtered arrivals in the last 24 hours. X also records the latest 30 completed polls with their provider, duration, stream results, accepted arrivals, and exclusion counts for already-seen posts, the source account, blocked accounts, and policy filtering.

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

### Agent experience

An identity's experience has three layers. A repository worker's notes are **repository experience**: they take precedence for that repository and always override global preferences. The orchestrator's notes are **global preferences**, marked *Weak suggestion · non-binding*: they need independent evidence from at least two repositories, carry no repository business logic, and yield to repository experience. A global role's notes are cross-project engineering method; a repository role's notes apply to its repository only.

Below the notes, **Temporary notes & pending observations** folds the temporary pool: one-off fixes and observations waiting for reflection. The pool is never injected into the standing prompt; an Agent recalls it on demand through `memory_recall`, and entries expire on their own. Each observation shows its kind, whether it was reflected, its reason, Ticket and expiry, and can be removed. Workers and the orchestrator offer **Reflect now**, which distills pending observations into notes and shows when it last ran; it reports why it skipped, for example too few repositories, no new observations or no reflection model.

Every experience section offers **Rules** (总结规则), which opens the team's agreements with the built-in templates unfolded: `memory/distill`, `memory/reflect/repo` and `memory/reflect/global` control how Tickets are distilled and reflected. Each can be overridden, reset or restored from prompt history like any other template; opening the team from the roster keeps them folded.

**Add Agent** takes a **Repository scope**: all repositories (a global role) or one known repository. A repository role is summoned only in that repository's Tickets, keeps its own memory, and overrides a global role with the same ID there. Its id is `role:<owner/repo>:<id>`; the roster shows the short repository name next to it, and its header shows **Repo: owner/repo**.

A repository worker (not `worker:default`) has a **Team members** (Team 成员) tab between Experience and Instructions. It lists the repository's own roles, tagged **Overrides global** or **Repository only**, each with **Manage →** to its page, and the global roles, each with a switch that disables or enables it for this repository (`PUT agents/worker:<repo>/team`). A global role overridden by a repository role with the same ID shows **Overridden here** and links to the repository version instead of a switch. The server refuses a change that would leave the repository without a writable role and a read-only audit role, and the switch stays as it was. **Add repository role** opens Add Agent locked to this repository.

## Settings groups

- **Sources** (on the Source page, **Configuration** tab): one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, experience thresholds, directory root, prepare command and blocked commands. Under the experience switch, three numbers set the unreflected signals that trigger reflection (1–20, default 1) and how many days one-off fixes (1–90, default 7) and observation signals (1–180, default 14) stay in the temporary pool; they are disabled while experience is off. Clicking an available variable inserts it into the prepare command.
- **Public tunnels:** one row per active Cloudflare Quick Tunnel: the GitHub webhook tunnel (when the webhook uses `cloudflare` mode) and each VM preview. Rows copy the callback URL or a reusable guest link, open the GitHub Source or the VM's network tab, and stop the tunnel; protected VM previews only open their VM. **Stop all** confirms first and leaves protected previews running.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
