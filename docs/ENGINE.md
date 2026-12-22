# How the telemetry engine works

Watchtower v2 answers three questions: was it up, how fast was it, and what broke. This is how, and why it was built this way.

## The problem it replaced

v1 saved database writes by skipping the check row when nothing had changed. But uptime was calculated as `UP rows / all rows`. While a site is healthy no rows are written, and while it is down every check writes one. After a single 100-minute outage in 30 days, v1 showed **22.2%** uptime. The true figure was 99.75%.

The write reduction was the right goal. Counting rows was the wrong measure.

## Uptime is a timeline

`StatusInterval` holds one row per status change: `DOWN from 14:05 to 14:50`. Uptime is time not down divided by time watched, so skipping unchanged checks costs no accuracy.

If checks stop arriving (dead cron, broken deploy), the silence becomes an `UNKNOWN` interval. It counts neither for nor against uptime.

The state machine is one pure function, `applyCheck(state, check) → { state, effects }`. It returns `null` for a duplicate or late check, so queue redelivery is harmless.

## Latency is a sketch

Stored averages cannot be combined into a percentile, and neither can stored p95s. Each region's response times go into a log-bucketed histogram instead (the DDSketch idea). Bin *i* covers `(γ^(i-1), γ^i]`, with γ chosen so any quantile read back is within **1%** of the true value.

Merging two sketches is adding their counts, which is exact. That allows tiers:

| Tier | Slice | Kept for |
|---|---|---|
| `M15` | 15 min | 7 days |
| `H1` | 1 hour | 35 days |
| `D1` | 1 day | forever |

Compaction loses time resolution and nothing else. `tests/integration.test.ts` checks that every percentile is identical before and after.

Failed probes are left out of the sketch. A 10 s timeout is not a response time.

**What it costs.** A healthy check is two row writes: a bucket upsert and the monitor row. For one monitor over 30 days that is 93% fewer rows than writing every check, and 57% less disk including indexes. The disk saving is smaller because each bucket is a JSON document. It is more than v1's write-on-change mode kept, and that is the price of correct answers.

## Ingest is one transaction

`ingestCheck` locks the monitor row, then updates the bucket, the timeline, the incident and the monitor together.

v1 sent each result to the persistence and incident workers at the same time. The incident worker counted failures by reading rows the persistence worker might not have written yet. Now they are chained: the incident job is queued only after the commit.

## Scheduling

v1 loaded every monitor on every tick and filtered them in Node. With 100,000 monitors on a local Postgres that took 2.7 s. Now `nextCheckAt` is indexed, and due monitors are claimed with `FOR UPDATE SKIP LOCKED`: about 5 ms, at any size.

A claim moves `nextCheckAt` two minutes ahead. Finishing the check sets the real next time. If the worker dies the claim lapses, so there is no lock to clean up and no leader to elect.

In queue mode the job id is the monitor's id, so a backlog stops growing instead of filling with repeats.

## Spending probe credits

Globalping's free account allows 500 tests an hour, and five regions cost five tests. At one check every 15 minutes, that ran out at 25 monitors.

The planner spreads the remaining credits over the checks still expected this hour. With plenty left, every check uses every region. As they run low it sends fewer scouts, rotating so each region still gets a turn, and at zero it checks from the server itself. A fifth is always held back. The moment a scout sees trouble the other regions are asked too, so a "down" verdict still rests on a full quorum. That covers 100 monitors with at least one remote region per check.

The trade-off: with few scouts, a fault only one region can see may take several checks to find.

After three failures in a row Globalping is left alone for two minutes, so checks do not queue up behind it.

## Alerts that survive

A status change and the note that someone must be told (`Incident.followUp`) commit together. Clearing the note and writing the alert to the outbox (`Delivery`) commit together. Sending comes after that. Whatever instant the process dies, a row says what is still owed, and the next sweep does it.

Each channel has its own row, so a broken webhook retries alone: 30 s, 2 min, 10 min, 1 h, 4 h, then it is marked failed and shown in Settings.

Delivery is at least once. Dying between sending and recording it would repeat the message, which for an outage is the right way to be wrong.

`pnpm chaos` checks all this by killing checkers with SIGKILL during outages.

## Jobs

A heartbeat is a monitor whose `nextCheckAt` is the moment its ping becomes late. When it comes off the schedule, nothing arrived. Everything after that is shared with websites: timeline, incidents, diagnosis, budgets. Run time goes into the same sketches, so "this job takes longer than it used to" needs no extra code.

## Diagnosis

Every hypothesis has a prior and collects evidence for and against it, weighted in log-odds. The scores are normalised into shares. The UI shows the evidence, so a wrong answer can be traced to the line that caused it. The shares rank causes; they are not calibrated probabilities.

What it looks at:

- **Dependencies.** Did something upstream break first? It walks to the deepest one that did.
- **Deploys.** Was a new version released in the hour before? DNS and certificate failures argue against it.
- **Error kinds.** DNS, TLS, refused, timeout, and the mix of status codes.
- **The run-up.** Slowing down first suggests load. Stopping dead suggests a deploy.
- **Regions.** Some regions failing while others are fine points at the network.
- **Phases.** Extra time waiting for the first byte is the server. Extra time in TCP and TLS is the path.
- **Everyone else.** If unrelated services failed at the same moment, suspect the probes.

"Slower than usual" compares the last hour with the previous week, per region, using Tukey's fence (Q3 + 1.5 × IQR). A p95 threshold goes blind once 5% of the week is slow, because the slow spell joins its own baseline. Quartiles hold until about 25%.

Diagnosis runs after the whole batch is stored. Otherwise a service checked before its database would be blamed for the database's failure.

### How good is it?

`pnpm bench 800 31337` injects one random fault per trial into an eight-service fleet, with 2% random probe failures and 15% of errors mislabelled, and asks for a diagnosis three checks later.

| | Correct |
|---|---|
| Injected cause named | 96.0% |
| Dependents blame the right service | 99.2% |
| Healthy services left alone | 98.8% |

Weakest: single-region faults (85%) and slowdowns too small to stand out (89%). The simulator and the rules share an author, so expect real incidents to be messier.

## Error budgets

A 99.9% target over 30 days allows 43.2 minutes of downtime. Burn-rate alerts follow the Google SRE Workbook: a long window proves it matters, a short one proves it is still happening. The short window stretches to two check intervals, since a 5-minute window over 15-minute checks would usually be empty.

A latency target ("95% under 800 ms") uses the same machinery, so a site that is up but unusable still raises an alert.
