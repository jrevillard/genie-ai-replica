const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createServer } = require("node:http");
const { once } = require("node:events");

// The deck has two variants: the full briefing and the 30 minute one.
// They share the sources, so the checks that only make sense for the
// slides one of them leaves out run against the full deck alone.
const VARIANTS = {
  full: {
    path: "../../../../site/static/presentations/agentic-migration/index.html",
    slides: 28,
    diagrams: 4,
    brands: 8,
    chapters: 6,
    position: { slide: 8, shown: 9 },
  },
  light: {
    path: "../../../../site/static/presentations/agentic-migration-30/index.html",
    slides: 20,
    diagrams: 2,
    brands: 3,
    chapters: 6,
    position: { slide: 8, shown: 7 },
  },
};
const args = process.argv.slice(2);
const variant = (args.find(arg => arg.startsWith("--variant=")) || "--variant=full").split("=")[1];
const spec = VARIANTS[variant];
if (!spec) throw new Error("Unknown variant: " + variant);
const html = readFileSync(args.find(arg => !arg.startsWith("--")) || resolve(__dirname, spec.path), "utf8");

const bundle = JSON.parse(html.match(/<script id="deck-i18n" type="application\/json">([\s\S]*?)<\/script>/)[1]);
const staticTitle = (html.match(/<title data-i18n="chrome\.deck\.title">([^<]*)<\/title>/) || [])[1] || "";
const unescapeHtml = (text) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">")
  .replaceAll("&quot;", "\"").replaceAll("&#x27;", "'").replaceAll("&amp;", "&");

async function check() {
  // The page chrome is written in the first language. The runtime rewrites
  // the title when it runs, so the served file itself has to carry it: a
  // reader whose script does not run, and every crawler, must still meet
  // the deck's own title rather than the last language the build ended on.
  assert.equal(unescapeHtml(staticTitle), bundle.slots.en["chrome.deck.title"],
    "the served " + variant + " deck carries its title in its own language");
  let served = html;
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(served);
  });
  const browser = await chromium.launch({
    executablePath: process.env.GENIE_MIGRATION_CHROMIUM || process.env.GENIE_OVERVIEW_CHROMIUM || undefined,
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/agentic-migration`;
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const externalRequests = [];
    await context.route("**/*", (route) => {
      if (route.request().url().startsWith(url)) return route.continue();
      externalRequests.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // The deck follows the browser's language when the reader has no
    // choice recorded. The English pass starts from English.
    await context.addInitScript(() => window.localStorage.setItem("genie-deck-language", "en"));
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector(".reveal.ready") && document.fonts.status === "loaded");
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.equal(await page.locator(".slides > section.deck-slide").count(), spec.slides);
    assert.equal(await page.title(), unescapeHtml(staticTitle));
    assert.equal(await page.locator(".slides > section.present").getAttribute("id"), "slide-01");

    async function slide(n) {
      const id = "slide-" + String(n).padStart(2, "0");
      await page.goto(url + "#/" + id);
      const visibleSlide = page.locator("section#" + id + ".present");
      await visibleSlide.waitFor({ state: "visible" });
      return visibleSlide;
    }
    // The first content slide: its source links render, its guided stage
    // advances, and the speaker view carries the notes and the clock.
    let current = await slide(2);
    assert.equal(await current.getAttribute("data-position"), "02");
    await current.getByRole("heading", { name: "Two paths answer from one corpus." }).waitFor();
    const [notes] = await Promise.all([page.waitForEvent("popup"), page.locator("#deck-notes").click()]);
    // The speaker view is Reveal's own: the current slide, the next one,
    // the notes and the clock.
    await notes.locator("#upcoming-slide").waitFor({ state: "visible" });
    assert.match(await notes.locator(".clock-value").textContent(), /\d/);
    await notes.locator(".speaker-controls-notes .value").waitFor({ state: "visible" });
    assert.match(await notes.locator(".speaker-controls-notes .value").textContent(), /legacy path/);
    await notes.close();

    // The diagram slides: every figure renders from the embedded SVG, and
    // the guided stages target nodes of the drawing.
    current = await slide(6);
    assert.equal(await current.locator("figure.diagram-paper svg").count(), 1);
    // On entry the scene is not guided yet: the idle route loop runs.
    await page.waitForFunction(() => {
      const edge = document.querySelector("#slide-06.present .diagram-idle");
      const motion = edge?.getAnimations()[0];
      return motion?.effect.getComputedTiming().currentIteration >= 1 && Number(getComputedStyle(edge).opacity) > .2;
    }, undefined, { timeout: 14000 });
    await current.locator(".stage-fragment").first().waitFor({ state: "attached" });
    await page.waitForTimeout(1200);
    const stages = await current.locator(".stage-fragment").count();
    for (let i = 0; i < stages; i++) {
      await page.keyboard.press("ArrowRight");
      await page.waitForTimeout(400);
    }
    await current.locator("g.node.is-target").first().waitFor({ state: "visible" });
    assert.ok(await current.locator(".diagram-trace.is-target").count() > 0);
    // Pause motion stops the idle loop; M resumes it.
    await page.getByRole("button", { name: "Pause motion", exact: true }).click();
    assert.equal(await current.locator(".diagram-idle").first().evaluate(edge => getComputedStyle(edge).animationName), "none");
    await page.getByRole("button", { name: "Resume motion", exact: true }).waitFor();
    await page.keyboard.press("m");
    await page.getByRole("button", { name: "Pause motion", exact: true }).waitFor();


    // The chapter opener precedes its chapter's first slide: the divider
    // chapter-03 sits between the chapter-2 slides and slide 11.
    await page.evaluate(() => { location.hash = "/chapter-03"; });
    const opener = page.locator("section#chapter-03.present");
    await opener.locator(".chapter-intro").waitFor();
    assert.match(await opener.locator(".chapter-intro h1").textContent(), /three harnesses/);
    assert.ok(await opener.locator(".chapter-intro").evaluate(el => getComputedStyle(el).animationName === "chapter-title-in"));
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator(".slides > section.present").getAttribute("id"), "slide-11");

    // The slide the light deck keeps at a different position proves both
    // decks read their own numbering.
    current = await slide(spec.position.slide);
    assert.equal(await current.getAttribute("data-position"), String(spec.position.shown).padStart(2, "0"));

    // The diagrams the light deck leaves out are only in the full deck.
    if (variant === "full") {
      current = await slide(10);
      await current.locator("figure.diagram-paper svg").waitFor();
      assert.match(await current.locator(".heading h1").textContent(), /pause is a run outcome/);
      current = await slide(19);
      await current.locator("figure.diagram-paper svg").waitFor();
      assert.match(await current.locator(".heading h1").textContent(), /OPEA retirement/);
    } else {
      assert.equal(await page.locator("#slide-10").count(), 0);
      assert.equal(await page.locator("#slide-16").count(), 0);
    }
    assert.equal(await page.locator("figure.diagram-paper svg").count(), spec.diagrams);

    // The brand strips carry the deck's technology marks, all loaded from
    // the file itself.
    assert.equal(await page.locator(".brand-strip img").count(), spec.brands);
    assert.deepEqual(await page.locator(".brand-strip img").evaluateAll(imgs =>
      imgs.filter(img => !img.complete || img.naturalWidth < 1).map(img => img.alt)), []);
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);

    // Each length carries its own chapter timings. The last slide belongs
    // to the last chapter, so its timing tells which timings the build
    // applied; the chapter openers number six (chapters 2-7; the cover
    // opens chapter 1 itself).
    await page.goto(url + "?check=entry");
    const ids = await page.locator(".slides > section.deck-slide").evaluateAll(slides => slides.map(node => node.id));
    const published = JSON.parse(readFileSync(resolve(__dirname, "../src/variants.json"), "utf8"));
    const reference = readFileSync(resolve(__dirname, "../src/slides/en.txt"), "utf8").split("\n")
      .filter((line) => line.startsWith("# ")).pop().split("|")[1];
    assert.equal(await page.locator(".slides > section.deck-slide").last().getAttribute("data-timing"),
      ((published[variant] || {}).timings || {})["7"] || reference,
      "the chapter timings are those of the " + variant + " deck");
    assert.equal(ids.filter(id => id.startsWith("chapter-")).length, spec.chapters);
    for (const id of ids) {
      await page.evaluate((hash) => { location.hash = hash; }, "/" + id);
      const s = page.locator("section#" + id + ".present.is-entering");
      await s.waitFor({ state: "visible" });
      const title = s.locator(".chapter-intro, .heading, .cover-content h1").first();
      assert.notEqual(await title.evaluate(node => getComputedStyle(node).animationName), "none", id);
    }
    await page.goto(url + "?reduced=1");
    await page.getByRole("button", { name: "Resume motion", exact: true }).waitFor();
    for (const id of ids) {
      await page.evaluate((hash) => { location.hash = hash; }, "/" + id);
      const s = page.locator("section#" + id + ".present");
      await s.waitFor({ state: "visible" });
      assert.equal(await s.evaluate(section => section.getAnimations({ subtree: true }).length), 0, id);
      const issues = await s.evaluate((el) => {
        const border = el.getBoundingClientRect();
        const footer = el.querySelector(".slide-footer").getBoundingClientRect();
        const selector = "h1, h2, .slide-content p, .cover-intro, .resources a, .diagram-paper, .chapter, .chapter-intro p, .chapter-track li";
        return Array.from(el.querySelectorAll(selector)).flatMap((node) => {
          const b = node.getBoundingClientRect();
          return b.bottom > footer.top - 7 || b.right > border.right - 22 || b.left < border.left + 22
            ? [node.textContent.slice(0, 55) + " · " + Math.round(b.bottom - border.top)]
            : [];
        });
      });
      assert.deepEqual(issues, [], "Content out of bounds on slide " + id);
      const diagramIssues = await s.locator("figure svg g.node").evaluateAll((nodes) => nodes.flatMap((node) => {
        const body = node.querySelector(":scope > :is(rect,polygon,circle,ellipse,path)");
        const label = node.querySelector("text");
        if (!body || !label) return [];
        const shape = body.getBoundingClientRect();
        const text = label.getBoundingClientRect();
        return text.right > shape.right + 1 || text.left < shape.left - 1 ? [label.textContent] : [];
      }));
      assert.deepEqual(diagramIssues, [], "Mermaid labels exceed shape on slide " + id);
      const clusterIssues = await s.locator("figure svg .cluster-label").evaluateAll((labels) => labels.flatMap((label) => {
        const bounds = label.getBoundingClientRect();
        const nodes = label.closest("svg").querySelectorAll("g.node > :is(rect,polygon,circle,ellipse,path)");
        return Array.from(nodes).flatMap((node) => {
          const box = node.getBoundingClientRect();
          return box.left < bounds.right - 1 && box.right > bounds.left + 1 &&
            box.top < bounds.bottom - 1 && box.bottom > bounds.top + 1 ? [label.textContent] : [];
        });
      }));
      assert.deepEqual(clusterIssues, [], "Mermaid group labels overlap nodes on slide " + id);
      if (id.startsWith("chapter-")) {
        assert.equal(await s.locator(".chapter-intro").evaluate(el => getComputedStyle(el).animationName), "none");
      }
    }
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(url + "#/slide-06");
    await page.getByRole("button", { name: "Resume motion", exact: true }).waitFor();
    assert.equal(await page.locator("#slide-06.present .diagram-idle").first().evaluate(edge => getComputedStyle(edge).animationName), "none");
    assert.deepEqual(errors, []);

    // The language-switch probe. The deck ships one language, so the switch
    // path is never exercised by the checks above — and the switch is where
    // the diagrams' long descriptions live: a diagram's aria-label and its
    // SVG <desc> come from ONE slot, so a switch that rewrites the label but
    // not the description describes the same figure twice, in two languages.
    // A synthetic second language rides a rewritten copy of the served file
    // (its own slots, prose no English slot carries), the probe boots it
    // through the same localStorage record the language selector writes,
    // and every figure must read that language in BOTH attributes.
    const probeBundleMatch = html.match(/<script id="deck-i18n" type="application\/json">([\s\S]*?)<\/script>/);
    assert.ok(probeBundleMatch, "the served deck carries the deck-i18n bundle");
    const probeBundle = JSON.parse(probeBundleMatch[1]);
    const figureKeys = [...html.matchAll(/data-i18n-aria="(diagram\.[0-9]+\.[a-z]+)"/g)].map((m) => m[1]);
    assert.ok(figureKeys.length > 0, "the served deck bakes data-i18n-aria diagram keys");
    probeBundle.languages.push({ code: "zz", label: "Probe", dir: "ltr" });
    probeBundle.slots.zz = Object.fromEntries(
      figureKeys.map((key, i) => [key, "Prose de contrôle du schéma " + (i + 1) + ", aucun emplacement anglais ne porte ce texte."])
    );
    probeBundle.slots.zz["chrome.deck.title"] = "Titre de contrôle";
    const probeJson = JSON.stringify(probeBundle).replaceAll("<", "\\u003c");
    served = html.replace(/(<script id="deck-i18n" type="application\/json">)[\s\S]*?(<\/script>)/, `$1${probeJson}$2`);
    const probeContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await probeContext.addInitScript(() => window.localStorage.setItem("genie-deck-language", "zz"));
    const probePage = await probeContext.newPage();
    const probeErrors = [];
    probePage.on("pageerror", (error) => probeErrors.push(error.message));
    await probePage.goto(url);
    await probePage.waitForFunction(() => document.querySelector(".reveal.ready") && document.fonts.status === "loaded");
    assert.equal(await probePage.locator("html").getAttribute("lang"), "zz");
    const described = await probePage.locator("figure.diagram-paper svg").evaluateAll((figures) =>
      figures.map((figure) => ({
        key: figure.getAttribute("data-i18n-aria"),
        label: figure.getAttribute("aria-label"),
        desc: figure.querySelector("desc") ? figure.querySelector("desc").textContent : null
      }))
    );
    assert.equal(described.length, figureKeys.length);
    for (const figure of described) {
      const expected = probeBundle.slots.zz[figure.key];
      assert.equal(figure.label, expected, figure.key + " reads another language than its probe slot");
      assert.equal(figure.desc, expected, figure.key + ": the <desc> kept another language than its aria-label");
    }
    assert.deepEqual(probeErrors, []);
    await probeContext.close();
    console.log("Checked all " + spec.slides + " slides of the " + variant + " deck, entry and idle motion, pause, notes, offline assets, reduced-motion navigation, bounds and the language switch");
  } finally {
    await browser.close();
    server.close();
  }
}
check().catch((error) => { console.error(error); process.exitCode = 1; });
