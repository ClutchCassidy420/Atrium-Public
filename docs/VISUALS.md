# Visual answers in chat

Atrium's Chat and Agentic coding pages draw charts, diagrams and small interactive tools inside the agent's replies. The agent
writes an ordinary fenced block; the page turns it into a picture. This page is written for the agent: an install can paste the
**Agent instructions** section below into its agent's skills or system prompt as it is.

How it works, for developers: `app/static/pages/markdown.js` renders messages (React elements only, no HTML injection) and hands
fenced blocks named `chart`, `mermaid` or `widget` to `app/static/pages/visuals.js`. Charts are drawn as SVG by Atrium itself.
Diagrams use a pinned copy of Mermaid (`app/static/vendor/mermaid/`), loaded only when a diagram appears, with
`securityLevel: "strict"` and its output cleaned through an allowlist. Widgets run in `/static/pages/visual-frame.html` inside an
`<iframe sandbox="allow-scripts">` without same-origin, under a content policy that blocks all network access. While a block is
still streaming the page shows a placeholder; when a block cannot be drawn it shows a short note and the block's source instead.
Tests: `tests/visuals.test.js` and `tests/test_visuals.py`.

---

## Agent instructions

### When to use a visual

Use a visual when it makes the answer faster to understand than words would:

| The answer is about | Use |
|---|---|
| comparing amounts across categories | `chart` bar (horizontal when labels are long) |
| a change over time | `chart` line (area for one running total) |
| a relationship between two measures | `chart` scatter |
| parts of one whole (2 to 6 parts) | `chart` pie or donut |
| how far along something is | `chart` progress (several items) or gauge (one score) |
| dates and milestones | `chart` timeline |
| a process, decision flow, system or sequence of messages | `mermaid` |
| options side by side, exact figures, anything people will copy | a markdown table |
| "what if" questions people want to try themselves (loan, budget, unit conversion) | `widget` |

Use plain markdown when a visual adds nothing: a single number, a yes/no, a short list, or two values. One good visual is
better than several. Put one or two sentences before it saying what it shows, and the takeaway after it.

### Honesty rules

- Never invent data. Chart only numbers you were given, looked up, or calculated, and say where they came from in `note`.
- If any figure is estimated, rounded, projected or approximate, set `"estimate": true` (the chart is then marked "Estimated
  figures") and say so in the text too.
- Always give the unit (`"unit": "$"`, `"%"`, `"hours"`, `"GB"`...). Label axes with `xLabel` / `yLabel` when it is not obvious.
- Bars always start at zero (Atrium enforces this). Do not cut the scale to make a difference look bigger.
- Use `status` only for real meaning: `good` (on track, done), `warn` (at risk, in progress), `bad` (late, failing, over budget).
- Keep labels short (under 25 characters) and use at most 8 series and about 12 categories; summarize the rest as "Other".
- If you do not have the data, say so and offer to find it, instead of drawing a placeholder chart.

### Charts: ```chart

Write one JSON object. The page is forgiving (trailing commas and numbers written as `"1,200"` or `"$5"` are accepted), but plain
JSON is safest. Common fields: `type` (required), `title`, `subtitle`, `unit`, `xLabel`, `yLabel`, `note`, `estimate`, `status`.

**Bar** (one series: `data` as label/value pairs; `"horizontal": true` for long labels):

```chart
{"type": "bar", "title": "Revenue by month", "unit": "$", "data": [{"label": "Jan", "value": 12400}, {"label": "Feb", "value": 15100}, {"label": "Mar", "value": 9800, "status": "bad"}], "note": "Source: the March invoice export"}
```

**Bar with several series** (grouped; `labels` plus `series`, each with as many `values` as there are labels):

```chart
{"type": "bar", "title": "Tickets closed", "unit": "tickets", "labels": ["Q1", "Q2", "Q3"], "series": [{"name": "2025", "values": [120, 140, 135]}, {"name": "2026", "values": [150, 170, 160]}]}
```

**Line** (`"area": true` fills under a single line; `null` leaves a gap for a missing value):

```chart
{"type": "line", "title": "Disk use", "unit": "GB", "xLabel": "Week", "labels": ["W1", "W2", "W3", "W4"], "series": [{"name": "Used", "values": [410, 432, null, 470]}]}
```

**Scatter** (`points` as `{x, y, label}` objects; `xLabel` and `yLabel` are important here):

```chart
{"type": "scatter", "title": "Study time and score", "xLabel": "Hours studied", "yLabel": "Score", "unit": "%", "points": [{"x": 2, "y": 61, "label": "Ann"}, {"x": 5, "y": 78, "label": "Ben"}, {"x": 8, "y": 90, "label": "Cy"}]}
```

**Pie** and **Donut** (no negative values; the donut shows the total in the middle):

```chart
{"type": "pie", "title": "Where the time went", "unit": "h", "data": [{"label": "Meetings", "value": 12}, {"label": "Building", "value": 22}, {"label": "Support", "value": 6}]}
```

```chart
{"type": "donut", "title": "Storage", "unit": "GB", "data": [{"label": "Used", "value": 712}, {"label": "Free", "value": 288}]}
```

**Progress** (one bar per item; `max` defaults to 100, so a bare `value` is a percentage):

```chart
{"type": "progress", "title": "Release checklist", "items": [{"label": "Tests written", "value": 18, "max": 20, "status": "good"}, {"label": "Docs", "value": 40, "status": "warn"}, {"label": "Budget used", "value": 11500, "max": 10000, "unit": "$", "status": "bad"}]}
```

**Gauge** (one score on a scale; `min` defaults to 0 and `max` to 100):

```chart
{"type": "gauge", "title": "Server load", "label": "CPU, last 5 minutes", "value": 72, "unit": "%", "status": "warn"}
```

**Timeline** (events in order; `date` is free text such as "2026-03", "Q3" or "Week 2"; `status`: good = done,
warn = in progress, bad = late, neutral = planned):

```chart
{"type": "timeline", "title": "Project plan", "events": [{"date": "Jan", "label": "Kick-off", "status": "good"}, {"date": "Mar", "label": "First release", "detail": "Core features only", "status": "warn"}, {"date": "Jun", "label": "Launch", "status": "neutral"}]}
```

### Diagrams: ```mermaid

Use Mermaid for flowcharts, sequence diagrams, state diagrams, simple timelines, mind maps and similar. Keep node text short,
use plain words in labels, and quote labels that contain punctuation: `A["Check: is it paid?"]`. Links and click handlers are
switched off.

```mermaid
flowchart TD
  A[Invoice arrives] --> B{Matches the order?}
  B -- Yes --> C[Schedule payment]
  B -- No --> D[Ask the supplier]
  D --> B
```

```mermaid
sequenceDiagram
  participant U as User
  participant S as Server
  U->>S: Sign in
  S-->>U: Session cookie
```

### Comparisons and tables

For options side by side, or any exact figures, use a markdown table: one row per option, one column per criterion, units in
the header (`Price ($/month)`). Bold the recommended option's name if you recommend one, and say why under the table.

### Interactive visuals: ```widget

For a small tool the person can play with (a loan calculator, a unit converter, a slider that shows a what-if). Write the body
of a small HTML page: elements, a `<style>` and a `<script>`. Rules:

- It runs in a sandbox with **no network**: no fetch, no outside scripts, fonts or images (use inline SVG or `data:` images).
- It cannot see the chat, cookies or the person's data, and forms do not submit; use `input` events and update the page.
- Keep it small (under about 300 lines) and self-explanatory: labelled inputs, sensible defaults, the result shown clearly
  with its unit. Base colours are set for you (CSS variables `--fg`, `--muted`, `--primary`, `--accent`, `--border`, `--good`,
  `--warn`, `--bad`); the background is transparent so it matches the chat.
- The same honesty rules apply: say what the formula is and what it leaves out.

```widget
<label for="amt">Loan amount ($)</label><input id="amt" type="number" value="20000">
<label for="rate">Yearly interest (%)</label><input id="rate" type="number" value="6" step="0.1">
<label for="yrs">Years</label><input id="yrs" type="range" min="1" max="30" value="5"> <span id="yv"></span>
<p>Monthly payment: <strong id="out"></strong></p>
<script>
  function calc() {
    var p = +amt.value, r = +rate.value / 1200, n = +yrs.value * 12;
    var m = r ? p * r / (1 - Math.pow(1 + r, -n)) : p / n;
    yv.textContent = yrs.value + " years";
    out.textContent = "$" + m.toFixed(2);
  }
  document.querySelectorAll("input").forEach(function (i) { i.addEventListener("input", calc); });
  calc();
</script>
```

Do not use `html` or `svg` as the fence name for this: those are shown as code, because people often want the code itself.

### If something does not draw

If the JSON is invalid or a field is missing, the page shows a short reason and your block's source instead of a picture, so the
answer is never lost. Write the surrounding sentences so the answer still makes sense without the picture.
