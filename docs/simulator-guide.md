# Simulator guide

The Simulator runs only simulated tournaments. It does not create runs from live
tournament data, assign real rings, or write to a live event.

## Running a rehearsal

1. On the **Events** page, choose **Simulations** and select an existing
   workspace, or choose **Create Simulation** (Administrator-only).
2. Use the standard Divisions, Ring Judges, and Judge Assignments screens to
   prepare that simulated tournament.
3. Open Tournament Simulator for the selected simulated tournament and create a
   run. Optionally supply a scenario seed for repeatable results.
4. Choose a time scale, then start the run. Use pause/resume, single-ring step,
   or stop to inspect its behavior.
5. Inspect the run overview, ring progress, events, and result summaries. The
   Simulator never runs a selected live tournament.
6. Reset to rehearse again from the initial snapshot, or delete the isolated run.

### Integrated simulation workspaces

Simulation database setup and all simulation operations are Administrator-only.
Before creating an event, open **Judge Management**, select **Simulation**, and
choose **Set Up Simulation DB**. This explicit action creates one shared
Simulation Judge DB with a configurable pool of 1-250 judges (180 by default)
and baseline experience for 30% of the pool. Certification proportions scale
with the selected size. The 250-judge limit applies only to fabricated
Simulation DB setup; Live CSV imports and future HQ API population are not
constrained by this limit.
Startup, event creation, and deleting the DB never create or recreate it.

Then use **Events → Simulations → Create Simulation** to open the Administrator-only
setup form and create event-specific competitors and volunteers from the shared
Simulation Judge DB. Registration presets are
120, 240, 400, 650, 860, and 1,075 competitors; custom sizes are also supported.
Workspace creation does not build or save divisions. Use the standard **Divisions**
screen to build, review, and save them, then use **Ring Judges** and **Judge
Assignments** to prepare staffing. Judge Assignments resolves event participants against the shared Simulation Judge DB.
Simulated assignment plans do not require Judging Coordinator approval; this
exemption applies only to isolated simulation workspaces, not live tournaments.
Choose between tournaments and simulations on the **Events** page. The selected
event carries across its related screens. Selecting a live tournament returns to
its live data context; it does not make that tournament available to the Simulator.
Competitors opens the generated roster read-only;
Volunteers opens the editable event-specific roster. Neither view reads or changes
live event data. The runner opens the workspace simulator, where the generated
event is available and the time scale starts at 5×. All views use the main HTTPS
app and its authentication, navigation, Head Table, and Audience View.

On completion, saved P1/P2 ring assignments create pending experience in the
shared Simulation Judge DB. A judge receives at most one record per run, at
their highest assigned ring role; the record does not distinguish phases.
Arbitrator reservations do not create experience credit. Review the event in
**Judge Management > Experience**: Administrators can approve its pending
simulation records together, while exceptions can be rejected individually.
This approval flow is limited to the Simulation Judge DB and never approves Live
records. Experience remains available if the source workspace is deleted.
Resetting or deleting a run removes only that run's service records. Only the
latest run may be reset. Only the last completed run
that supplied judging service records may be deleted, and only after all
simulated tournaments are stopped. Any number of runs that have not started may
also be deleted. **Close workspace** releases its runtime but preserves the
event setup and run history; active runs must be stopped or completed first.
The setup form can edit the event name, type, and tournament days for future
runs; existing run snapshots retain their original values. Event date,
competitor count, and derived ring allocation cannot be changed in place.
Simulation workspaces support 1 to 1,075 competitors. Ring sizing assumes four
GUP divisions averaging seven competitors each, then chooses the smallest
supported layout that accommodates the estimated GUP load: 2x2 (4), 2x3 (6),
3x4 (12), 4x4 (16), 4x5 (20), or 5x5 (25) rings. The default 600-competitor
event uses a 4x4 layout.

**Delete** in the setup form removes the simulated tournament workspace and its event/run
history, but not the shared Simulation Judge DB or service history. To remove
that database, use **Judge Management → Simulation → Delete Simulation DB**.
All workspaces must be closed and all simulated tournaments stopped first.
Deleting the shared DB does not remove event rosters; explicitly set up a new
shared DB before opening or creating simulation events again. The first shared
DB setup discards any legacy per-workspace judge DB files.

### Preparing a live tournament

Event Setup has one **Save Changes** action for event details, one/two-day format,
and ring dimensions. Before operational use, saving automatically synchronizes
the event's operational ring layout; activating the event is not required.
All event settings lock once real operational use begins, including while paused.
Live tournaments use CSV imports and the Live Judge DB. The setup form creates
a separate tournament with generated competitors and volunteers; it does not
copy or run the live tournament.

For an abandoned live/test event run, stop tablet activity and use Event Setup's
**Reset run / Return to preparation**. It archives results, ring state, and event
settings under that event's `run-archives` directory, clears operational state,
unlocks settings, and deactivates the tournament if it was active, while preserving
competitors and prepared divisions. Activate the tournament again before resuming
live operations.
This differs from Tournament Simulator's **Reset run**, which resets only the
selected simulation run. Live and simulated tournament settings, rosters, and
judging databases remain separate.

The time scale is a simulated-time multiplier. At 2x, one modeled minute takes
30 real seconds; at 5x, 12 seconds; at 20x, 3 seconds. The selector offers 2x,
5x, 10x, 20x, and faster options. The API accepts values from 1 through 3600.
The controls page initially selects 20x; API-created runs default to 600x unless
their speed is changed. Loaded runs retain their saved speed, including on reset.

## Viewing a run

### Loading and deleting history

On the Simulator page, use **Saved simulation runs / Simulation history** to
select an existing run. Entries show its simulated tournament, status, short ID,
and creation time. **Refresh history** reloads this list.

The **Simulated tournament** dropdown identifies the selected simulation whose
saved divisions are used to create a new run; it is separate from run history.

To remove history, select the unwanted simulation, pause or stop it if running,
then click **Delete run** and confirm. Only that run's isolated data is deleted;
the real tournament is unchanged. **Reset run** instead keeps the run and its speed, clearing
its progress and results so it can be rehearsed again. Deleting a run or detecting
a missing saved run clears its displayed rings, unassigned pool, and event log.
The Simulator overview count and lower division-pool section both use
**Unassigned divisions** for divisions without an active or queued ring slot.

### Collapsible history, deletion, and recent events

Both **Saved simulator runs** and **Recent simulator events** start minimized.
Buttons follow a role-based size scale: primary and restart-confirmation
buttons are 44 px tall, standard buttons 38 px, and the small Expand/Minimize
utility buttons 28 px. On touch screens every button grows to at least 44 px
(36 px for Expand/Minimize).
Use the small **Expand** button to open a panel and **Minimize** to collapse it
again. Each panel remembers its state in this browser; monitoring continues
while it is minimized.

Use **Select all deletable** to select all unstarted runs and, when all
simulated tournaments are stopped, the last completed run that supplied judging
service records. Earlier service history is retained, and started runs without
service records do not qualify. The server verifies eligibility before
removing each run and its isolated data. Deleting the currently viewed run
clears its monitoring panels.

Recent events identify the selected event and full run ID and show the latest
30 matching events, newest first. New events record their actual occurrence
date/time, displayed in local time, plus separately labeled simulated elapsed
time. Historical entries without an actual timestamp say **Actual time not
recorded (historical event)**; their old virtual calendar is not presented as
an actual date. Existing logs are not rewritten.

Repetitive phase-progress updates are hidden by default, while phase completions,
queue/bootstrap activity, report/loading transitions, division completions, and
errors remain visible. Check **Show repetitive phase progress updates** for
the detailed progress log. These diagnostics are not the ring results report.

### Local server restart control

The **Admin** tab in Tournament Management (`/admin/`, separate from the
Simulator page) includes **Server maintenance - local administrator**.
Server restart is an administration function and is not on the Simulator page.
**Check server status** shows a large, color-coded, timestamped result (green:
restart available; amber: running but restart unavailable; red: not responding).
It restarts the managed service group, including production connections, not just
the selected simulation. A standalone managed launcher restarts only its own
service. It does not restart independently launched surfaces. Use it only during
a planned break and warn ring operators first.

One-time setup for the existing Windows shortcut:

1. Stop the old server with Ctrl+C.
2. Right-click the shortcut, open **Properties**, and change **Target** to:
   `"C:\Program Files\nodejs\node.exe" "C:\Karate4\tournament-server\server-launcher.js"`
3. Keep **Start in** set to `C:\Karate4\tournament-server`.
4. Configure the shortcut's environment with `TOURNAMENT_HTTPS_CONFIG` pointing
   to `C:\TournamentPrivate\https\server.json`, then start it. The managed launcher
   stays running and starts the server. Missing TLS configuration fails startup.
   Prefer `.\launch-surfaces.ps1` for the coordinated three-service installation.

The multi-surface PowerShell launcher also uses the managed launcher for each
surface. Existing directly launched servers must be stopped before switching;
do not start a second server on an occupied port.

On the server computer, visit `https://tourn-svr.home.arpa:3443/admin/` (or the applicable
HTTPS surface port) and sign in as an Administrator. The configured fixed IP can
replace the hostname. HTTP/localhost entry points are no longer supported.
Click **Restart services...**, read the warning, type **RESTART**,
and choose **Confirm restart**. **Cancel** or Escape leaves the server running.
The server stops accepting new work, drains pending requests, stops and saves
running/paused simulations, closes its database, and asks the launcher to start
a fresh process. The page waits for a different server instance, then reloads.
Saved live and simulated tournament data and results remain intact. Stopped
simulations require reset
before rerunning; they are not automatically resumed.

The control requires a server-owned source address, the configured HTTPS host,
an Administrator session, same-origin/CSRF checks, a per-process confirmation
token and explicit confirmation. With the three-service launcher it restarts all
three minimized services and reopens home when all are ready; standalone
`node server-launcher.js` controls only its own HTTPS service. Other LAN clients
cannot invoke it. A directly launched server shows the control as unavailable
instead of exiting without a relauncher.

If reconnection times out, inspect the launcher command window and use
**Check server status**. Do not start a duplicate server. A crash or failed
shutdown is logged and is not automatically restarted in a loop.

### Running order and two-day rehearsals

Simulated tournaments have an **Event format** setting in Event Setup: **One day**
(the default for older events) or **Two days**. A new simulation snapshots that
setting; changing the simulated tournament later does not change an existing run.
Create a new run to rehearse a changed format.

Automatic simulator allocation and projected starts share this order:
Black Belts oldest age bracket first; then Tiny Tigers and Special Dragons
together youngest bracket first; then Gup youngest bracket first. Gender does
not affect scheduling. Equal brackets use numeric division number as the
tie-breaker. Mixed-age bands use their actual age range and are labeled in Ring
Assignment. Existing manual initial assignments remain deliberate overrides
of category priority, but cannot put Day 2 divisions into Day 1.

One-day runs continue filling free ring slots when earlier-priority divisions
have been assigned; they do not wait for every earlier division to finish.
Two-day runs restrict Day 1 to BB. Once every ring finishes Day 1 and saves its
results, the run enters **day-break**. Click **Start Day 2**, confirm, and it
continues with TT/SD then Gup. Both days retain their results and diagnostic
events. Day 2 does not start automatically or after a clock delay. If there are
no BB divisions, starting Day 1 reaches the checkpoint without competition.

Until Day 2 is explicitly started, its starts and overall tournament completion
remain unavailable; the overnight break is not guessed. Reset clears both days'
progress and returns to Day 1 using the saved format.

The Ring Assignment category buttons (**All**, **BB**, **TT**, **SD**, **Gup**)
only filter the visible tiles; they do not change allocation or prediction
priority. Simulator Ring Assignment remains read-only; use the Simulator page
for the Day 2 control.

### Ring Assignment

Choose a run in the **View** source selector. A prominent
**SIMULATION - READ ONLY** banner identifies the selected mode.

- View the run's isolated unassigned pool, queues, current divisions, and
  completion history.
- Select rings and show competitor lists.
- Assignment clicks, pointer/native dragging, queue removal, ring reset, and
  layout changes are blocked.
- New runs keep eligible divisions unassigned until a simulated tablet
  bootstraps. The simulator queues the next division only when the active
  division reaches Awards.
- Forecast clocks are local wall-clock times scaled by the selected speed;
  pool durations are labeled **real min**, not modeled tournament minutes.
- Paused/inactive runs retain durations but show unavailable starts.
- Refreshes occur every ten seconds. Source changes discard late responses;
  an unavailable run shows an error rather than falling back to live data.

Use the Simulator page to control execution and speed, not Ring Assignment.

### Head Table and Audience View

Both support selecting an isolated run instead of the active event. Simulation
views are read-only and clearly labeled. Audience snapshots contain public
division descriptions and progress, not competitor records. Queued start
predictions use the local wall clock and accelerated remaining work.

## Timing and interpretation

Execution uses the same phase baseline as live planning estimates. See
[Shared timing model and confidence](../README.md#shared-timing-model-and-confidence)
for setup, entrant, bout, review, and awards allowances.

Eight entrants in all three disciplines take 64 modeled minutes per division.
Two such divisions per ring take about 128 modeled minutes: 64 real minutes at
2x or 25.6 at 5x, excluding small protocol overheads and unreported delays.
Timing has no random pace variation; scenario seeds affect generated results.
Phase progress updates four times per phase. Rings advance independently.
After awards reach 100%, a ring displays **Uploading report** while preparing
and saving its run-scoped JSON results, then **Loading division** before setup
for its next division. Each transition has a 30-second modeled protocol allowance,
scaled by the selected speed; actual file operations can add overhead. These are
simulator-only operation states, not new production/tablet competition phases.
When no divisions remain for the ring, its phase is **Idle**, not Waiting.
Pause/resume preserves pending operation time; speed changes rescale remaining
time rather than skipping it.

The overview records local-clock start and completion times. Its start label is
**Tournament started** and its running forecast is **Estimated Tournament Completion**.
While running, its
finish forecast includes remaining phase work, queues, and unassigned divisions
projected onto the earliest available rings. It is approximate, not a guaranteed
scheduler finish. Paused, stopped, or failed runs have no live finish estimate.
Reset clears timestamps; historical runs lacking them show "Not recorded".
After a timing-model update, restart the server and create or reset a run;
historical logs and results are not rewritten.

## Isolation, assignments, and recovery

Each run snapshots saved groups and initial assignments under
`simulator-runs/<runId>/`: `groups.json`, `initial-ring-assignments.json`,
run-only `ring-assignments.json`, `judge-assignments.json`, `manifest.json`,
and `results/`.
The selected simulated tournament's saved groups and assignments remain
unchanged; live tournament data is never read or modified.

Each ring initially queues at most one division, using its first saved manual
assignment when present. On activation it draws the next division from the
shared pool into its single queued slot. Remaining manual assignments and
unassigned incomplete divisions share that pool; completed groups are excluded.
Creation rejects missing source files, no eligible groups, and missing or
duplicated division references.

Stop preserves workspace progress. Reset restores initial assignments and clears
only that run's results, preserving speed. Delete removes only the named run.
In-progress runs discovered after a server restart are failed and require reset.

Assignment, manifest, and result saves use atomic replacement with unique
temporary files. `EPERM`, `EACCES`, and `EBUSY` failures retry up to five times,
with 620 ms total waiting per save. Synchronous retries briefly delay server
work; they never delete an existing file to force replacement. Failed saves
clean up their temporary file and log cleanup errors.

In-memory assignments advance only after successful replacement. A result saved
before an assignment failure remains deduplicated by submission ID. Persistent
failures visibly fault the ring/run rather than skipping work. Release file locks
or correct access, then reset; faulted runs are not automatically repaired.

## Developer reference

### APIs

All paths below are under `/api/simulator/runs`.

| Method and suffix | Purpose |
| --- | --- |
| `GET /` | List runs |
| `POST /` | Create from explicit `{ "eventName": "..." }` |
| `GET /:runId` | Manifest, diagnostics, progress, and result summaries |
| `POST /:runId/start` | Start asynchronous execution |
| `POST /:runId/step` | Advance one operation with `{ "ringId": "ring-a-1" }` while created or paused |
| `POST /:runId/pause`, `/resume`, `/stop` | Lifecycle controls |
| `POST /:runId/speed` | Set `{ "speed": 20 }` |
| `POST /:runId/reset` | Restore isolated initial state |
| `DELETE /:runId` | Delete the run workspace |
| `POST /:runId/run` | Wait synchronously for completion |
| `GET /:runId/log` | Ordered events and errors |
| `GET /:runId/results` | Run-scoped result summaries |
| `GET /:runId/ring-assignment` | Read-only assignment board and scaled predictions |
| `GET /:runId/head-table` | Read-only Head Table projection |
| `GET /:runId/audience` | Public audience projection |

### Engine and reproducibility

`backend/dayOfSimulator.js` orchestrates prebuilt groups and ring assignments:
queue, bootstrap, phase heartbeats, completion packet, then the next assignment.
`step()` advances one operation. `runToCompletion()` runs without wall-clock
delays, whereas asynchronous start honors speed.

Clients must declare matching `simulationScope` and implement `queue`,
`bootstrap`, `heartbeat`, and `complete`. The run-scoped adapter never invokes
active-event ring routes or writes to the event result store.

`getState()` includes status, virtual time, operation count, ordered events,
errors, and per-ring active phase, queued/pending/completed groups, counts, and
failure details. Running to completion allows other rings to continue after one
fails, then returns failed status; individual steps still throw errors.

Reproducibility metadata includes scenario ID/seed, `startAt`, `stepDurationMs`,
and the SHA-256 fingerprint of group and initial-assignment snapshots. The same
seed, start time, groups, and assignments reproduce the scenario; its ID is
derived from those inputs unless supplied explicitly. Packets include run,
scenario, seed, and simulated completion time.

### Sparring result generation

Packet builders receive `selectEligibleSparringCompetitors()` and
`simulateSparringDivision()`. Entrants must be checked in with sparring
registration `REGISTERED`. Brackets use height ordering, roster-stable seeded
byes, and adjacent same-studio swaps when the next bout is within four inches.

Generated outcomes model one-point deductions per two standard warnings,
disqualification at three warnings, first-to-three/time-expired results, and the
app's rounds and placement labels. Seeded results are repeatable. This is a
server-side port, not execution of Android/Kotlin code; app parity changes need
matching implementation and regression tests.

### Validation

Run `npm test` and `git diff --check`. Focused coverage includes simulator timing,
engine/integration, run store, scheduler, assignment projections, and viewer
read-only/source-switch regressions. Rehearsals should compare predicted starts
with observed ring transitions and verify independent progress for unequal
division sizes.
