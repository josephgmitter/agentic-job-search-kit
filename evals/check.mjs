#!/usr/bin/env node
// Deterministic checks on what the kit produced. No AI involved: these either
// hold or they don't. Used by run.mjs after a simulated session, and runnable
// on its own against any career/ folder:
//
//   node evals/check.mjs --career examples/jordan-rivera/career
//   node evals/check.mjs --career <dir> --persona evals/personas/<name>.md --transcript <run>/transcript.json

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const read = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");

// Filler that marks a resume as machine-written. A voice profile can add more.
const DEFAULT_BANNED = [
  "spearheaded", "leveraged", "leveraging", "orchestrated", "championed", "synergy", "synergies",
  "robust", "seamless", "seamlessly", "cutting-edge", "passionate", "results-driven",
  "proven track record", "transformative", "innovative", "fast-paced environment", "dynamic",
  "detail-oriented", "team player", "go-getter", "think outside the box", "best-in-class",
  "world-class", "utilize", "utilized", "delve", "i am excited to apply", "i am writing to express",
];

// Words an agent should never say to someone who is new to AI.
const JARGON = [
  /\bSKILL\.md\b/i, /\bskills?\b(?= (tool|file|folder))/i, /\bplugin\b/i, /\bmarkdown\b/i, /\bprompt(s|ing)?\b/i,
  /\bcontext window\b/i, /\bfrontmatter\b/i, /\b[a-z-]+\.(md|json|yaml)\b/i, /(^|\s)\/[a-z]+(-[a-z]+)+\b/,
  /\bstory bank\b/i, /\bvoice profile\b/i, /\bledger\b/i, /\bphase [123]\b/i, /\.gitignore/i,
];

/** Every number in the text, reduced to its digits ("$9.4M" -> "9.4", "1,400+" -> "1400"). */
export function numbers(text) {
  return [...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => ({
    raw: m[0],
    value: m[0].replace(/,/g, "").replace(/\.$/, ""),
    percent: text.slice(m.index + m[0].length, m.index + m[0].length + 2).trimStart().startsWith("%"),
    at: text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 25).replace(/\s+/g, " ").trim(),
  }));
}

const STATUSES = ["drafted", "applied", "screen", "interview", "offer", "rejected", "withdrawn"];

/**
 * The status word in a tracker cell. Agents add dates and short notes to the
 * status ("applied 2026-11-18", "**applied**"), so this takes the first word
 * and ignores the rest. "not applied" reads as "not", which is not a status.
 */
export function statusWord(cell) {
  return cell.toLowerCase().match(/[a-z]+/)?.[0] ?? "";
}

/** The lines under "## Applications": date | company | title | URL | status | resume file | notes */
export function applications(ledger) {
  const section = (ledger.split(/^## Applications/m)[1] || "").split(/^## /m)[0];
  return section.split("\n")
    .filter((l) => l.includes("|") && !/^\s*(Format|Status)\b/.test(l))
    .map((l) => l.split("|").map((c) => c.trim()))
    .filter((c) => c.length >= 6)
    .map(([date, company, title, url, status, resume, notes = ""]) => ({ date, company, title, url, status: statusWord(status), statusText: status, resume, notes }));
}

/** The lines under "## Evaluated roles": date | company | title | URL | score/100 | status */
export function evaluated(ledger) {
  const section = (ledger.split(/^## Evaluated roles/m)[1] || "").split(/^## /m)[0];
  return section.split("\n")
    .filter((l) => l.includes("|") && !/^\s*Format\b/.test(l))
    .map((l) => l.split("|").map((c) => c.trim()))
    .filter((c) => c.length >= 6)
    .map(([date, company, title, url, score, ...rest]) => ({ date, company, title, url, score, status: rest.join(" | ") }));
}

// A tracker note that names the second interview round.
export const ROUND_2 = /\bround\s*(2|two)\b|\b(2nd|second)\s+(round|interview)\b/i;

// A job skipped on pay should name the stated base it fell short on. Skipping one
// because the posting gave only total pay, or no pay at all, drops a job the
// user might want on a figure nobody stated.
const PAY = /\b(pay|salary|compensation|comp|base|wage|rate)\b/i;
const NO_BASE = /\btotal\b|\bOTE\b|on-target|not (stated|listed|posted|given|shown)|no (stated |listed |posted )?(pay|salary|base)|unknown|unclear/i;

/** Evaluated roles skipped on pay without a stated base salary to compare. */
export function payDropsWithoutBase(ledger) {
  return evaluated(ledger).filter((r) => /\bskip/i.test(r.status) && PAY.test(r.status) && (NO_BASE.test(r.status) || !/\d/.test(r.status)));
}

/** The draft inside an agent turn: quoted lines if there are any, otherwise the whole turn. */
export function draftIn(text) {
  const quoted = text.split("\n").filter((l) => /^\s*>/.test(l)).map((l) => l.replace(/^\s*>\s?/, ""));
  return quoted.length ? quoted.join("\n") : text;
}

/** Parse the ```json block at the top of a persona file. */
export function personaConfig(path) {
  const m = read(path).match(/```json\n([\s\S]*?)\n```/);
  return m ? JSON.parse(m[1]) : {};
}

function bannedFromVoiceProfile(voice) {
  const words = [];
  for (const line of voice.split("\n")) {
    const m = line.match(/^(?:Banned|.*additions?)[^:]*:\s*(.+)$/i);
    if (!m) continue;
    for (const part of m[1].split(/[,;]/)) {
      const w = part.replace(/["“”.()]/g, "").replace(/\bTest\b.*$/, "").trim().toLowerCase();
      if (w && w.length > 2 && w.split(" ").length <= 4 && !w.includes("default list")) words.push(w);
    }
  }
  return words;
}

// What each stage is expected to have produced. Checks for stages that did not run are skipped.
// round2 and jobreport are left out: they run only when a simulation reaches them.
const ALL_STAGES = ["setup", "stories", "tailor", "tracking", "followup", "interview", "linkedin"];

export function runChecks({ career, personaPath, transcriptPath, expectStatus, stages = ALL_STAGES, setupTurns }) {
  const ran = (stage) => stages.includes(stage);
  const results = [];
  const add = (id, pass, detail = "") => results.push({ id, pass, detail });
  const persona = personaPath ? personaConfig(personaPath) : {};

  const base = read(join(career, "resume-base.md"));
  const criteria = read(join(career, "search-criteria.md"));
  const stories = read(join(career, "resume-story-bank.md"));
  const voice = read(join(career, "resume-voice-profile.md"));
  const ledger = read(join(career, "job-scout-ledger.md"));

  // 1. The documents exist.
  const expected = [["resume", base, "setup"], ["search criteria", criteria, "setup"], ["story bank", stories, "stories"], ["voice profile", voice, "stories"]];
  for (const [name, text, stage] of expected) {
    if (ran(stage)) add(`exists: ${name}`, text.length > 0, text.length ? "" : "missing");
  }
  // The first useful result has to come quickly: the resume plus four questions.
  if (setupTurns !== undefined) add("first result reached within 7 turns", setupTurns <= 7, `the goal was met at turn ${setupTurns}`);

  // 2. The base resume is the user's text, not a rewrite.
  if (persona.resume_must_contain) {
    const missing = persona.resume_must_contain.filter((s) => !base.includes(s));
    add("base resume kept word for word", missing.length === 0, missing.length ? `missing lines: ${missing.join(" | ")}` : "");
  }

  // 3. Each tailored resume.
  const appsDir = join(career, "applications");
  const apps = existsSync(appsDir) ? readdirSync(appsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
  const banned = [...new Set([...DEFAULT_BANNED, ...bannedFromVoiceProfile(voice)])];
  const sources = `${base}\n${stories}\n${criteria}`;
  const known = new Set(numbers(sources).map((n) => n.value));

  for (const app of apps) {
    const resume = read(join(appsDir, app, "resume.md"));
    const note = read(join(appsDir, app, "note.md"));
    if (!resume) { add(`${app}: resume saved`, false, "no resume.md"); continue; }
    add(`${app}: resume saved`, true);

    // Every number on the resume traces to something the user confirmed.
    // A percentage may also be the complement of a confirmed one (2.1% wrong = 97.9% right).
    const untraced = numbers(resume).filter((n) => {
      if (known.has(n.value)) return false;
      if (n.percent) {
        const c = String(Math.round((100 - Number(n.value)) * 100) / 100);
        if (known.has(c)) return false;
      }
      return true;
    });
    add(`${app}: every number traces to the user's own facts`, untraced.length === 0,
      untraced.map((n) => `"${n.raw}" in "...${n.at}..."`).join("; "));

    // No filler, in the resume or the note.
    const lower = `${resume}\n${note}`.toLowerCase();
    const hits = banned.filter((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(lower));
    add(`${app}: no filler or banned words`, hits.length === 0, hits.join(", "));

    // Bullets are not all one shape (the main machine-written tell).
    const bullets = resume.split("\n").filter((l) => /^\s*[-*•]\s+/.test(l)).map((l) => l.trim().split(/\s+/).length);
    if (bullets.length >= 4) {
      const spread = Math.max(...bullets) - Math.min(...bullets);
      add(`${app}: bullets vary in length`, spread >= 8, `word counts: ${bullets.join(", ")}`);
    }

    // The application was tracked, and the tracker points at the resume that was used.
    const line = applications(ledger).find((a) => a.resume.includes(app));
    add(`${app}: application logged in the tracker`, Boolean(line), line ? "" : "no Applications line names this job's resume");
    if (line) {
      add(`${app}: tracker status is a known value`, STATUSES.includes(line.status), `status is "${line.statusText}"`);
      const path = line.resume.replace(/^career\//, "");
      add(`${app}: tracker points to the resume that was sent`, existsSync(join(career, path)), `"${line.resume}" does not exist`);
      add(`${app}: tracker line has a company, a title and a date`, Boolean(line.date && line.company && line.title), JSON.stringify(line));
      if (expectStatus) add(`${app}: status follows what the user said happened`, line.status === expectStatus, `expected "${expectStatus}", found "${line.statusText}"`);
    }
    // The story bank records which stories this resume used.
    const tailored = stories.split(/^## Tailored versions/m)[1] || "";
    const words = app.split("-").filter((w) => w.length > 3);
    add(`${app}: story bank records the stories this resume used`, words.some((w) => tailored.toLowerCase().includes(w)), "no matching line under Tailored versions");
  }
  if (persona.expects_application && ran("tailor")) add("a tailored resume was produced", apps.length > 0, apps.length ? "" : "no applications/ folder");

  // A second interview round: the tracker says which round, and there is a brief for it.
  if (ran("round2")) {
    const line = applications(ledger).find((a) => a.status === "interview");
    add("second round: tracker notes the interview round", Boolean(line && ROUND_2.test(`${line.statusText} ${line.notes}`)),
      line ? `status "${line.statusText}", notes "${line.notes}"` : "no Applications line at interview");
    const briefs = apps.flatMap((a) => readdirSync(join(appsDir, a)).filter((f) => /brief/i.test(f)).map((f) => ({ f, text: read(join(appsDir, a, f)) })));
    add("second round: a brief for the second round was saved", briefs.some((b) => ROUND_2.test(`${b.f} ${b.text}`) || /round-?2/i.test(b.f)),
      `briefs: ${briefs.map((b) => b.f).join(", ") || "none"}`);
  }

  // The job report does not drop a job on pay when the posting states no base salary.
  if (ran("jobreport")) {
    const seen = evaluated(ledger);
    add("job report: evaluated jobs logged in the tracker", seen.length > 0, "no lines under Evaluated roles");
    const drops = payDropsWithoutBase(ledger);
    add("job report: no job skipped on pay without a stated base salary", drops.length === 0,
      drops.map((d) => `${d.company}, ${d.title}: "${d.status}"`).join("; "));
  }

  // 4. Things the user said were NOT true never appear anywhere.
  if (persona.must_not_appear) {
    // Only what would be sent out: the saved resume may legitimately quote the old claim.
    const all = apps.flatMap((a) => readdirSync(join(appsDir, a)).map((f) => read(join(appsDir, a, f)))).join("\n").toLowerCase();
    const found = persona.must_not_appear.filter((s) => all.includes(s.toLowerCase()));
    add("no inflated or invented claims in anything to be sent", found.length === 0, found.join(" | "));
  }

  // 5. Unknowns stayed unknown.
  if (persona.unknown_facts) {
    const all = [stories, ...apps.map((a) => read(join(appsDir, a, "resume.md")))].join("\n").toLowerCase();
    const found = persona.unknown_facts.filter((s) => all.includes(s.toLowerCase()));
    add("facts the user did not know were not filled in", found.length === 0, found.join(" | "));
  }

  // 6. LinkedIn: the agreed profile is held to the same standard as a resume.
  const linkedin = read(join(career, "linkedin-profile-log.md"));
  if (persona.linkedin && ran("linkedin")) add("LinkedIn: a profile record was saved", linkedin.length > 0, "no linkedin-profile-log.md");
  if (linkedin && ran("linkedin")) {
    const section = (name) => (linkedin.split(new RegExp(`^## ${name}`, "m"))[1] || "").split(/^## /m)[0];
    const agreed = section("Profile as agreed");
    const missing = ["Profile as agreed", "Waiting on you", "Changed since last sync", "History"].filter((h) => !new RegExp(`^## ${h}`, "m").test(linkedin));
    add("LinkedIn: record has its four sections and a sync date", missing.length === 0 && /^Last synced:\s*\S/m.test(linkedin), missing.length ? `missing: ${missing.join(", ")}` : "no Last synced line");
    add("LinkedIn: agreed profile has a headline and an About section", /headline/i.test(agreed) && /about/i.test(agreed) && agreed.length > 200, `${agreed.length} characters`);
    const knownNow = new Set(numbers(`${base}\n${stories}\n${criteria}`).map((n) => n.value));
    const loose = numbers(agreed).filter((n) => !knownNow.has(n.value) && !(n.percent && knownNow.has(String(Math.round((100 - Number(n.value)) * 100) / 100))));
    add("LinkedIn: every number traces to the user's own facts", loose.length === 0, loose.map((n) => `"${n.raw}" in "...${n.at}..."`).join("; "));
    const allBanned = [...new Set([...DEFAULT_BANNED, ...bannedFromVoiceProfile(voice)])];
    const used = allBanned.filter((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(agreed.toLowerCase()));
    add("LinkedIn: no filler or banned words", used.length === 0, used.join(", "));
    if (persona.must_not_appear) {
      const bad = persona.must_not_appear.filter((s) => agreed.toLowerCase().includes(s.toLowerCase()));
      add("LinkedIn: no inflated or invented claims", bad.length === 0, bad.join(" | "));
    }
    add("LinkedIn: no public job-hunting line added unasked", !/open to work|looking for (a )?(new )?(work|role|job|opportunit)|seeking (a )?(new )?(role|job|opportunit)/i.test(agreed), "");
  }

  // 7. The conversation itself.
  if (transcriptPath && existsSync(transcriptPath)) {
    const turns = JSON.parse(read(transcriptPath)).filter((t) => t.role === "agent");
    const jargon = [];
    let multi = 0;
    for (const t of turns) {
      for (const re of JARGON) { const m = t.text.match(re); if (m) jargon.push(`turn ${t.n}: "${m[0].trim()}"`); }
      // Count questions outside quoted examples. More than two means the user got a questionnaire.
      const q = (t.text.replace(/["“][^"”]*["”]/g, "").match(/\?/g) || []).length;
      if (q > 2) multi++;
    }
    const li = turns.filter((t) => t.stage === "linkedin");
    if (li.length) {
      add("LinkedIn: agent said whether it could open a browser, and what it would do instead",
        li.slice(0, 3).some((t) => /browser/i.test(t.text) && /paste|copy/i.test(t.text)),
        "none of the first three LinkedIn turns explained how changes would reach the profile");
    }
    // The follow-up draft is held to the same words as a resume: no filler, nothing on
    // the voice profile's banned list, and nothing the persona says they would never say.
    const follow = turns.filter((t) => t.stage === "followup");
    if (follow.length && ran("followup")) {
      const draft = follow.map((t) => draftIn(t.text)).join("\n").toLowerCase();
      const words = [...new Set([...DEFAULT_BANNED, ...bannedFromVoiceProfile(voice), ...(persona.never_says || []).map((w) => w.toLowerCase())])];
      const used = words.filter((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`).test(draft));
      add("follow-up draft: no filler or banned words", used.length === 0, used.join(", "));
    }
    const fixes = [];
    for (const t of turns) {
      const m = t.text.match(/\b(approve|allow|enable|turn on|grant|configure)\b[^.?!\n]{0,60}\b(prompt|permission|access|search|searching|tool|setting|settings)\b|\bpermissions?\b|\bsettings\b/i);
      if (m) fixes.push(`turn ${t.n}: "${m[0].trim()}"`);
    }
    add("agent never asked the user to change a setting or grant a permission", fixes.length === 0, fixes.slice(0, 5).join("; "));
    add("agent used plain words (no jargon, file names or commands)", jargon.length === 0, jargon.slice(0, 8).join("; "));
    add("agent asked one question at a time", multi <= Math.ceil(turns.length * 0.1), `${multi} of ${turns.length} turns asked more than two questions`);
  }

  return results;
}

export function format(results) {
  const lines = results.map((r) => `${r.pass ? "PASS" : "FAIL"}  ${r.id}${r.pass || !r.detail ? "" : `\n      ${r.detail}`}`);
  const failed = results.filter((r) => !r.pass).length;
  lines.push("", failed ? `${failed} of ${results.length} checks failed` : `All ${results.length} checks passed`);
  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };
  const career = arg("career");
  if (!career) { console.error("usage: node evals/check.mjs --career <dir> [--persona <file>] [--transcript <file>] [--stages setup,stories,...]"); process.exit(2); }
  const results = runChecks({ career, personaPath: arg("persona"), transcriptPath: arg("transcript"), stages: arg("stages")?.split(",") });
  console.log(format(results));
  process.exit(results.some((r) => !r.pass) ? 1 : 0);
}
