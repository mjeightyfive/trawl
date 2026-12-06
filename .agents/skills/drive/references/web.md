# Web probes

Offer these with the toolset when the surface is a web UI, and build only the ones the author
picks. Each runs locally in the browser automation the repository already uses, and reports in
a line. Neither needs a model to judge a screenshot.

## Dark mode from one load

A second theme doubles the screenshots and, done naively, the page loads. Shoot it from one load:

1. Load the page once in light. Record the computed `color` and `background-color` of a small
   fixed set of elements: `body`, the main surface, a heading, a link, a control.
2. Switch `prefers-color-scheme` to dark on the same page, wait a frame for styles to settle,
   and record the same set.
3. If nothing changed, the page has no dark styles. Skip it and print that it was skipped,
   rather than storing a second identical baseline.
4. Otherwise step through each width and take one snapshot per width and theme, without
   reloading.
5. Count the page loads and assert one per page. A reload that slips into the loop doubles the
   run time silently.

The deliberate failure that the generator's section 4, Prove, asks for is a wrong baseline
name: the snapshot must report the missing or mismatched baseline.

## Hit targets

Finds controls too small to hit. For each interactive element (`a`, `button`, `input`,
`select`, `summary`, `[role=button]` and the like):

1. Sample a grid of points over the element's box, grown on every side by the target size.
2. Keep the points where `document.elementFromPoint` returns the element, a descendant, or a
   `label` bound to it. A pseudo-element resolves to its host, so a `::before` that enlarges the
   hit area counts with no extra code.
3. Measure the box of the kept points. Fail under 24 by 24 CSS pixels, or 44 by 44 at a touch
   width.
4. Exempt links inside running text: a link in a sentence is as tall as its line, and the
   inline exception in the target-size success criterion covers it.

Store today's failures as a baseline that may only shrink. A new failure fails the run, and so
does a baseline entry that now passes, so the file is pruned as fixes land.
