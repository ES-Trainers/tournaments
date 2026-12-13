/* ==========================================================
   ES Trainers — BGMI registration page (register-bgmi.js)

   What this file does:
   - Reads ?id=<tournamentId> and listens to ONE Firestore
     document: tournaments/<id> in the existing bgmi-firebase
     project (same config + SDK version as bgmi.js).
   - Shows the tournament, checks whether registration is open,
     validates the squad form, shows Rules & Terms, and lets the
     player review their entry.
   - Check Availability: reads tournaments/<id>/teamNames/<sha256 key>.
   - Verify Account: Firebase Google sign-in, then reads
     tournaments/<id>/leaderEmails/<sha256 key>.
   - Verify Team: re-runs every check fresh (see section 13).
   - Pay: on swipe the Apps Script backend re-validates everything, stores
     the registration server-side and creates ONE Razorpay order for it (the
     amount is the tournament's entry fee, decided by the server). Only then
     does this page open Razorpay Standard Checkout for that order. Checkout's
     success callback is sent to the backend, which verifies the signature with
     the STORED order id, fetches the payment from Razorpay and registers the
     team. A lost callback, closed tab or refresh is recovered by asking the
     server (it finds the payment by its order), and a 5-minute server trigger
     reconciles every unresolved order.
   - Celebration: only when the backend answers ok + status "confirmed"
     a full-screen ES Trainers overlay appears (animation, then a
     persistent success screen). Continue closes it and resets ONLY the
     frontend form; it never touches the saved registration or payment.

   What this file deliberately does NOT do:
   - It never writes registrations or payment status to Firestore.
     Only the Apps Script backend does, after verifying payment.
   - It never holds a Razorpay secret and never sends a price: the amount and the order are decided by the server from the tournament document.
   ========================================================== */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import { getFirestore, doc, onSnapshot, getDoc } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import { evaluate, formatDateTimeIST } from "./tournament-lifecycle.js";
import { buildCard, patchCard, buildView, resolveEntryFee } from "./tournament-card.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";

/* ---- 1. Config (same values as bgmi.js) ---- */

const CONFIG = {
  collectionName: "tournaments",
  openStatus: "registration_open",
  listRoute: "bgmi.html#tournaments",
};

const BGMI_FIREBASE = {
  appName: "bgmi",
  config: {
    apiKey: "AIzaSyBug5r0hXPRCK8x6O6TasSlFFtx378_6iw",
    authDomain: "bgmi-firebase.firebaseapp.com",
    projectId: "bgmi-firebase",
    storageBucket: "bgmi-firebase.firebasestorage.app",
    messagingSenderId: "144306362464",
    appId: "1:144306362464:web:3a91a4e8381f2eb7af4b05",
    measurementId: "G-37YDZGRFXR",
  },
};

// Deploy 7
const PAYMENT_BACKEND_URL = "https://script.google.com/macros/s/AKfycby3ks5_L925IAYjo7cKYIm6ZIvBvEagFmX8CO-6W5ExDONIm1QsE21eOi9jjWk33wZZ/exec";


/* ---- 2. Small helpers ---- */

const $ = (selector, root = document) => root.querySelector(selector);
const byId = (id) => document.getElementById(id);

/* Only touch the DOM when the value really changed (no flicker). */
function setText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}
function setHidden(node, hidden) {
  if (node && node.hidden !== hidden) node.hidden = hidden;
}

const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function toCount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return parseInt(value.trim(), 10);
  return null;
}

function money(value) {
  if (typeof value === "number" && Number.isFinite(value)) return "₹" + value.toLocaleString("en-IN");
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function formatDate(value) {
  if (value === undefined || value === null || value === "") return null;
  try {
    const date = value?.toDate ? value.toDate() : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return typeof value === "string" && value.trim() ? value.trim() : null;
    }
    return new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(date);
  } catch {
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }
}

/* A Firestore document id never contains "/" and is never "." or "..". */
function readTournamentId() {
  const raw = new URLSearchParams(window.location.search).get("id");
  const id = raw ? raw.trim() : "";
  if (!id || id.length > 150 || id.includes("/") || id === "." || id === "..") return "";
  return id;
}

/* Display only. The backend decides the real amount from the tournament document. */
function parseFeeInr(value) {
  const m = String(value ?? "").replace(/,/g, "").match(/\d+(\.\d+)?/);
  const n = m ? Number(m[0]) : 0;
  return n > 0 ? n : null;
}

function normalizeTournament(data) {
  const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
  let rules = data.rules;
  if (Array.isArray(rules)) rules = rules.filter((r) => typeof r === "string").join("\n");
  rules = typeof rules === "string" ? rules.trim() : "";
  return {
    title: text(data.title),
    date: formatDateTimeIST(evaluate(data, Date.now()).startMs) || formatDate(data.date),
    lifecycle: evaluate(data, Date.now()),
    match: text(data.match),
    fee: resolveEntryFee(data).label,   /* same priority as the backend: registrationFee > entryFeeInr > entryFee */
    feeInr: resolveEntryFee(data).inr,
    prize: money(data.prizePool),
    status: text(data.status),
    max: toCount(data.maxTeams),
    registered: toCount(data.registeredTeams),
    rules,
  };
}

/* Registration availability is decided from the real document only. */
function getEligibility(t) {
  const lc = t.lifecycle;
  if (lc && lc.phase === "invalid") {
    return { open: false, title: "Registration is unavailable", message: "The tournament schedule has not been published correctly yet, so registration is paused. Please check back soon." };
  }
  if (lc && lc.phase === "expired") {
    return { open: false, title: "Tournament has started", message: "This tournament has already started, so registration is closed." };
  }
  if (lc && lc.phase === "closed") {
    return { open: false, title: "REGISTRATION CLOSED", message: "Registration closed 48 hours before the scheduled tournament (" + formatDateTimeIST(lc.deadlineMs) + "). New registrations are no longer accepted." };
  }
  if (t.status !== CONFIG.openStatus) {
    const messages = {
      upcoming: "Registration has not opened for this tournament yet.",
      live: "This tournament is already live, so registration is closed.",
    };
    return {
      open: false,
      title: "Registration is closed",
      message: messages[t.status] || "This tournament is not accepting registrations right now.",
    };
  }
  if (t.max !== null && t.registered !== null && t.registered >= t.max) {
    return { open: false, title: "Tournament is full", message: "All team slots are taken, so registration is closed." };
  }
  return { open: true };
}

/* ---- 3. Firebase ---- */

const app = initializeApp(BGMI_FIREBASE.config, BGMI_FIREBASE.appName);
const db = getFirestore(app);
const auth = getAuth(app);

/* ---- 4. Elements and state ---- */

const el = {
  statePanel: byId("state-panel"),
  stateTitle: byId("state-title"),
  stateText: byId("state-text"),
  stateAction: byId("state-action"),
  grid: byId("reg-grid"),
  summary: byId("summary"),
  formCol: byId("form-col"),
  heroSub: byId("hero-sub"),
  banner: byId("status-banner"),
  bannerTitle: byId("banner-title"),
  bannerBody: byId("banner-body"),
  form: byId("reg-form"),
  fields: byId("form-fields"),
  reviewBtn: byId("review-btn"),
  errorSummary: byId("error-summary"),
  errorList: byId("error-list"),
  rulesStatus: byId("rules-status"),
  openRules: byId("open-rules"),
  rulesDialog: byId("rules-dialog"),
  rulesContent: byId("rules-content"),
  acceptRules: byId("accept-rules"),
  reviewDialog: byId("review-dialog"),
  reviewContent: byId("review-content"),
  submitRegistration: byId("submit-registration"),
  submitNotice: byId("submit-notice"),
  checkNameBtn: byId("check-name-btn"),
  nameMsg: byId("team-name-check-msg"),
  verifyAccountBtn: byId("verify-account-btn"),
  verifyAccountLabel: byId("verify-account-label"),
  accountMsg: byId("account-msg"),
  verifyTeamBtn: byId("verify-team-btn"),
  formActions: byId("form-actions"),
  verifyIssues: byId("verify-issues"),
  verifyIssuesList: byId("verify-issues-list"),
  payBox: byId("pay-box"),
  payBtn: byId("pay-btn"),
  payLabel: byId("pay-label"),
  payAmt: byId("pay-amt"),
  payMsg: byId("pay-msg"),
  pbPanel: byId("pb-panel"),
  pbFee: byId("pb-fee"),
  pbStatus: byId("pb-status"),
  pbRestart: byId("pb-restart"),
  pbReopen: byId("pb-reopen"),
  pbCheck: byId("pb-check"),
  successBox: byId("success-box"),
  successId: byId("success-id"),
  successPayment: byId("success-payment"),
  successTitle: byId("success-title"),
  successStatus: byId("success-status"),
  successNote: byId("success-note"),
  vfy: byId("verify-overlay"),
  vfyCard: document.querySelector("#verify-overlay .vfy__card"),
  vfyTitle: byId("vfy-title"),
  vfyMsg: byId("vfy-msg"),
  vfyId: byId("vfy-id"),
  vfyPay: byId("vfy-pay"),
  vfyActions: byId("vfy-actions"),
  vfyRetry: byId("vfy-retry"),
  vfyClose: byId("vfy-close"),
  vfyStages: byId("vfy-stages"),
  vfyReopen: byId("vfy-reopen"),
  vfyRestart: byId("vfy-restart"),
  cele: byId("celebrate"),
  celeFx: byId("cele-fx"),
  celeIntro: byId("cele-intro"),
  celeFinal: byId("cele-final"),
  celeTeam: byId("cele-team"),
  celeSkip: byId("cele-skip"),
  celeTitle: byId("cele-title"),
  celeFTournament: byId("cele-f-tournament"),
  celeFTeam: byId("cele-f-team"),
  celeFAmount: byId("cele-f-amount"),
  celeFAmountRow: byId("cele-f-amount-row"),
  celeFReg: byId("cele-f-reg"),
  celeFPay: byId("cele-f-pay"),
  celeFPayRow: byId("cele-f-pay-row"),
  celeContinue: byId("cele-continue"),
};

const state = {
  tournament: null,
  eligibility: null,
  rulesAccepted: false,
  rulesTextShown: null,
};

/* ---- 5. Blocking states (missing id, not found, load error) ---- */

function showBlockingState({ title, text, error = false, action }) {
  setText(el.stateTitle, title);
  setText(el.stateText, text);
  el.statePanel.classList.toggle("state--error", error);
  if (action) {
    setText(el.stateAction, action.label);
    el.stateAction.setAttribute("href", action.href);
  } else {
    el.stateAction.setAttribute("href", CONFIG.listRoute);
    setText(el.stateAction, "View tournaments");
  }
  setHidden(el.statePanel, false);
  setHidden(el.grid, true);
  setText(el.heroSub, "Tournament unavailable");
}

function hideBlockingState() {
  setHidden(el.statePanel, true);
  setHidden(el.grid, false);
}

/* ---- 6. Tournament rendering (patches only what changed) ---- */

/* Tournament summary = the shared compact card (tournament-card.js). Built once, then patched
   in place (also by the 1-second timer below, so the deadline countdown stays live). */
let summaryCard = null;
function renderSummaryCard() {
  if (!state.raw || !el.summary) return;
  if (!summaryCard) {
    summaryCard = buildCard("compact", "h2");
    el.summary.replaceChildren(summaryCard);
  }
  patchCard(summaryCard, buildView({ ...state.raw, id: readTournamentId() }, Date.now()));
}

function renderBanner(t, eligibility) {
  const warnings = [];
  if (eligibility.open) {
    if (t.max === null || t.registered === null) warnings.push("Slot availability is not set for this tournament, so we cannot confirm free slots.");
    if (!t.fee) warnings.push("Entry fee is not set for this tournament.");
  }
  const show = !eligibility.open || warnings.length > 0;
  setHidden(el.banner, !show);
  if (!show) return;

  el.banner.className = "notice notice--warn";
  if (!eligibility.open) {
    setText(el.bannerTitle, eligibility.title);
    el.bannerBody.replaceChildren(Object.assign(document.createElement("p"), { textContent: eligibility.message }));
  } else {
    setText(el.bannerTitle, "Heads up");
    const ul = document.createElement("ul");
    warnings.forEach((w) => ul.appendChild(Object.assign(document.createElement("li"), { textContent: w })));
    if (el.bannerBody.textContent !== warnings.join("")) el.bannerBody.replaceChildren(ul);
  }
}

function renderTournament(data) {
  state.raw = data;
  const t = normalizeTournament(data);
  const eligibility = getEligibility(t);
  state.tournament = t;
  state.eligibility = eligibility;

  hideBlockingState();
  setHidden(el.formCol, false);

  const title = t.title || "BGMI Tournament";
  setText(el.heroSub, title);
  const docTitle = `${title} Registration | ES Trainers`;
  if (document.title !== docTitle) document.title = docTitle;

  renderSummaryCard();
  renderBanner(t, eligibility);

  renderRules(t);
  applyLock();
  renderPayButton();
  if (!eligibility.open && !vs.pay.pending && !vs.pay.done) invalidateTeamVerification();
}

/* ---- 7. Rules & Terms ---- */

function renderRules(t) {
  if (state.rulesTextShown === t.rules) return;
  /* Rules changed (or first load): any earlier acceptance no longer applies. */
  state.rulesTextShown = t.rules;
  state.rulesAccepted = false;
  invalidateTeamVerification();
  updateRulesStatus();

  const box = el.rulesContent;
  box.replaceChildren();
  if (!t.rules) {
    const p = document.createElement("p");
    p.className = "rules__missing";
    p.textContent = "The rules for this tournament have not been added yet. Registration cannot be completed until ES Trainers publishes them.";
    box.appendChild(p);
  } else {
    t.rules.split(/\n+/).map((s) => s.trim()).filter(Boolean).forEach((line) => {
      const p = document.createElement("p");
      p.textContent = line; /* textContent only: rules are never parsed as HTML */
      box.appendChild(p);
    });
  }
  el.acceptRules.disabled = !t.rules;
}

function updateRulesStatus() {
  const missing = !state.tournament || !state.tournament.rules;
  const node = el.rulesStatus;
  node.className = "rules-box__status";
  if (state.rulesAccepted) {
    node.classList.add("rules-box__status--ok");
    setText(node, "Accepted. It is saved with your registration after payment.");
  } else if (missing) {
    node.classList.add("rules-box__status--bad");
    setText(node, "Rules are not published for this tournament yet.");
  } else {
    setText(node, "Not accepted yet.");
  }
}

/* ---- 8. Validation ---- */

const PLAYERS = [1, 2, 3, 4, 5];
const GENDERS = ["Male", "Female", "Other"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UID_RE = /^\d{8,12}$/;

/* Identical rules to normalizePhone_ in Code.gs: Indian mobile numbers only. Accepted: 7069331761, +917069331761, 917069331761
   (spaces / hyphens allowed). Wrong length, other country codes, a doubled +91 or anything malformed returns null, never "fixed". */
function normalizePhone(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!/^\+?[\d\s-]+$/.test(s)) return null;
  let d = s.replace(/[\s-]/g, "");
  if (d.charAt(0) === "+") { if (d.indexOf("+91") !== 0) return null; d = d.slice(3); }
  else if (d.length === 12 && d.indexOf("91") === 0) d = d.slice(2);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}
/* The one canonical format sent to the server and stored: +91XXXXXXXXXX. */
function canonicalPhone(value) {
  const n = normalizePhone(value);
  return n ? `+91${n}` : null;
}
/* Display only (review screen): +91 70693 31761 */
function formatPhoneDisplay(value) {
  const n = normalizePhone(value);
  return n ? `+91 ${n.slice(0, 5)} ${n.slice(5)}` : "";
}
/* The +91 prefix is part of the page, not of the input, so it cannot be edited or removed. The input holds digits only.
   "+" and other characters are dropped; a typed or pasted "+91…" / "91…" number (12 digits) is reduced to its 10 digits; nothing is
   ever silently cut: an 11 or 13 digit entry stays visible so validation reports it instead of accepting a wrong number. */
function sanitizePhoneInput(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 12 && d.indexOf("91") === 0) d = d.slice(2);
  return d.slice(0, 13);
}
function initPhoneField() {
  const input = byId("p1-phone");
  input.addEventListener("input", () => {
    const clean = sanitizePhoneInput(input.value);
    if (clean !== input.value) input.value = clean;
  });
  input.addEventListener("paste", (event) => {
    const text = event.clipboardData && event.clipboardData.getData("text");
    if (typeof text !== "string") return;
    event.preventDefault();
    input.value = sanitizePhoneInput(text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const PHONE_TAKEN_MESSAGE = "This phone number is already registered for this tournament. Each phone number can only be used for one team registration.";

function val(id) {
  const node = byId(id);
  return node ? collapse(node.value) : "";
}

function playerFilled(n) {
  return ["name", "ign", "uid", "gender"].some((k) => val(`p${n}-${k}`) !== "");
}

/* Returns { fieldId: message } for everything that is wrong right now. */
function validateAll() {
  const errors = {};
  const set = (id, msg) => { if (!errors[id]) errors[id] = msg; };

  const team = val("team-name");
  if (!team) set("team-name", "Enter your team name.");
  else if (team.length < 3) set("team-name", "Team name must be at least 3 characters.");
  else if (team.length > 30) set("team-name", "Team name can be at most 30 characters.");

  const uidSeen = new Map();
  PLAYERS.forEach((n) => {
    const p = `p${n}`;
    if (n === 5 && !playerFilled(5)) return; /* untouched substitute is fine */

    const name = val(`${p}-name`);
    if (!name) set(`${p}-name`, "Enter the player's name.");
    else if (name.length < 2) set(`${p}-name`, "Name must be at least 2 characters.");

    const ign = val(`${p}-ign`);
    if (!ign) set(`${p}-ign`, "Enter the BGMI profile name.");
    else if (ign.length < 2) set(`${p}-ign`, "Profile name must be at least 2 characters.");

    const uid = val(`${p}-uid`);
    if (!uid) set(`${p}-uid`, "Enter the BGMI UID.");
    else if (!UID_RE.test(uid)) set(`${p}-uid`, "UID must be 8 to 12 digits, numbers only.");
    else uidSeen.set(uid, [...(uidSeen.get(uid) || []), `${p}-uid`]);

    if (!GENDERS.includes(val(`${p}-gender`))) set(`${p}-gender`, "Select a gender.");
  });

  uidSeen.forEach((ids) => {
    if (ids.length > 1) ids.forEach((id) => set(id, "This UID is already used by another player in your team."));
  });

  const email = val("p1-email");
  if (!email) set("p1-email", "Enter the leader's email address.");
  else if (!EMAIL_RE.test(email) || email.length > 120) set("p1-email", "Enter a valid email address.");

  const phone = val("p1-phone");
  if (!phone) set("p1-phone", "Enter the leader's phone number.");
  else if (!normalizePhone(phone)) set("p1-phone", "Enter exactly 10 digits of an Indian mobile number (+91 is added automatically).");

  return errors;
}

function showFieldError(id, message) {
  const input = byId(id);
  const out = byId(`${id}-error`);
  if (!input || !out) return;
  setText(out, message || "");
  if (message) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

function fieldLabel(id) {
  const input = byId(id);
  const label = $(`label[for="${id}"]`);
  const legend = input.closest("fieldset")?.querySelector("legend");
  const who = legend ? legend.textContent.replace(/\s*\(optional\)\s*/i, "").trim() : "";
  const what = label ? label.textContent.trim() : id;
  return who && who !== "Team details" ? `${who}: ${what}` : what;
}

function showSummary(errors) {
  const ids = Object.keys(errors);
  el.errorList.replaceChildren();
  ids.forEach((id) => {
    const li = document.createElement("li");
    const a = document.createElement("a");
    a.href = `#${id}`;
    a.textContent = `${fieldLabel(id)} — ${errors[id]}`;
    a.addEventListener("click", (event) => {
      event.preventDefault();
      byId(id).focus();
    });
    li.appendChild(a);
    el.errorList.appendChild(li);
  });
  setHidden(el.errorSummary, ids.length === 0);
}

/* Order of the fields as they appear on the page (for focus + summary). */
function fieldOrder() {
  return [...el.form.querySelectorAll("input[id], select[id]")].map((n) => n.id);
}

function applyErrors(errors) {
  fieldOrder().forEach((id) => showFieldError(id, errors[id] || ""));
  const ordered = {};
  fieldOrder().forEach((id) => { if (errors[id]) ordered[id] = errors[id]; });
  return ordered;
}

let attempted = false;

/* ---- 9. Review panel ---- */

function addBlock(parent, heading, rows) {
  const block = document.createElement("section");
  block.className = "rev__block";
  const h = document.createElement("h3");
  h.textContent = heading;
  const dl = document.createElement("dl");
  rows.forEach(([k, v]) => {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    dl.append(dt, dd);
  });
  block.append(h, dl);
  parent.appendChild(block);
}

function buildReview() {
  const t = state.tournament;
  const box = el.reviewContent;
  box.replaceChildren();

  addBlock(box, "Tournament", [
    ["Name", t.title || "BGMI Tournament"],
    ["Entry fee", t.fee || "Not set"],
  ]);
  addBlock(box, "Team", [["Team name", val("team-name")]]);
  PLAYERS.forEach((n) => {
    const p = `p${n}`;
    if (n === 5 && !playerFilled(5)) return;
    const rows = [
      ["Name", val(`${p}-name`)],
      ["Profile name", val(`${p}-ign`)],
      ["UID", val(`${p}-uid`)],
      ["Gender", val(`${p}-gender`)],
    ];
    if (n === 1) {
      rows.push(["Email", val("p1-email").toLowerCase()]);
      rows.push(["Phone", formatPhoneDisplay(val("p1-phone"))]);
    }
    addBlock(box, n === 1 ? "Player 1 — Team Leader" : n === 5 ? "Player 5 — Substitute" : `Player ${n}`, rows);
  });
  addBlock(box, "Status", [
    ["Rules & Terms", "Accepted"],
    ["Team name / email check", "Done when you click Verify Team"],
    ["Payment", "Online, after Verify Team"],
    ["Registration", "Confirmed automatically once the payment is verified"],
  ]);
}

/* ---- 10. Events ---- */

function onSubmit(event) {
  event.preventDefault();
  if (!state.eligibility || !state.eligibility.open) return;
  attempted = true;

  const ordered = applyErrors(validateAll());
  showSummary(ordered);
  const firstId = Object.keys(ordered)[0];
  if (firstId) {
    setHidden(el.errorSummary, false);
    el.errorSummary.focus({ preventScroll: false });
    return;
  }

  if (!state.tournament.rules) {
    updateRulesStatus();
    el.openRules.focus();
    return;
  }
  if (!state.rulesAccepted) {
    el.rulesStatus.className = "rules-box__status rules-box__status--bad";
    setText(el.rulesStatus, "Open the Rules & Terms and accept them to continue.");
    el.openRules.focus();
    return;
  }

  buildReview();
  el.reviewDialog.showModal();
}

function onFieldBlur(event) {
  const id = event.target.id;
  if (!id || !byId(`${id}-error`)) return;
  const errors = validateAll();
  /* A substitute that is still empty must not be nagged on blur. */
  showFieldError(id, errors[id] || "");
  if (attempted) showSummary(applyErrors(errors));
}

function onFieldInput(event) {
  const id = event.target.id;
  if (event.target.getAttribute("aria-invalid") !== "true") return;
  const errors = validateAll();
  showFieldError(id, errors[id] || "");
}

function initDialogs() {
  el.openRules.addEventListener("click", () => el.rulesDialog.showModal());
  el.submitRegistration.addEventListener("click", () => {
    el.reviewDialog.close();
    el.verifyTeamBtn.scrollIntoView({ block: "center", behavior: "smooth" });
    el.verifyTeamBtn.focus({ preventScroll: true });
  });
  el.acceptRules.addEventListener("click", () => {
    if (!state.tournament || !state.tournament.rules) return;
    state.rulesAccepted = true;
    updateRulesStatus();
    invalidateTeamVerification();
    el.rulesDialog.close();
  });
  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => byId(btn.dataset.close).close());
  });
}

function initForm() {
  initPhoneField();
  el.form.addEventListener("submit", onSubmit);
  el.form.addEventListener("focusout", onFieldBlur);
  el.form.addEventListener("input", onFieldInput);
  el.form.addEventListener("change", onFieldInput);
  el.form.addEventListener("input", onRegistrationChanged);
  el.form.addEventListener("change", onRegistrationChanged);
  el.checkNameBtn.addEventListener("click", onCheckName);
  el.verifyAccountBtn.addEventListener("click", onVerifyAccount);
  el.verifyTeamBtn.addEventListener("click", onVerifyTeam);
  initSwipePay(); /* must register before onPay so it can swallow real pointer clicks */
  initButtonLoadingStyle();
  el.payBtn.addEventListener("click", onPay);
  el.pbRestart.addEventListener("click", restartPaymentSession);
  el.pbReopen.addEventListener("click", reopenPaymentWindow);
  el.pbCheck.addEventListener("click", onCheckStatus);
  el.vfyRetry.addEventListener("click", onVerifyRetry);
  el.celeSkip.addEventListener("click", showCelebrationFinal);
  el.celeContinue.addEventListener("click", onCelebrationContinue);
  el.vfyReopen.addEventListener("click", onVerifyReopen);
  el.vfyRestart.addEventListener("click", onVerifyRestart);
  el.vfyClose.addEventListener("click", hideVerify); /* polling continues in the background; the swipe-panel buttons stay available */
  el.cele.addEventListener("keydown", trapCelebrationFocus);
}


/* ---- 11. Navbar + mobile menu (same behaviour as bgmi.js) ---- */

function initNavbar() {
  const nav = document.querySelector(".nav");
  if (!nav) return;
  const setScrolled = () => nav.classList.toggle("nav--scrolled", window.scrollY > 12);
  setScrolled();
  window.addEventListener("scroll", setScrolled, { passive: true });
}

function initMobileMenu() {
  const toggle = document.querySelector(".nav__toggle");
  const menu = document.getElementById("mobile-menu");
  if (!toggle || !menu) return;
  const links = menu.querySelectorAll("a");

  const open = () => {
    menu.classList.add("mobile-menu--open");
    toggle.setAttribute("aria-expanded", "true");
    document.body.classList.add("no-scroll");
    if (links[0]) links[0].focus();
  };
  const close = ({ restoreFocus = true } = {}) => {
    menu.classList.remove("mobile-menu--open");
    toggle.setAttribute("aria-expanded", "false");
    document.body.classList.remove("no-scroll");
    if (restoreFocus) toggle.focus();
  };

  toggle.addEventListener("click", () => {
    if (menu.classList.contains("mobile-menu--open")) close(); else open();
  });
  links.forEach((link) => link.addEventListener("click", () => close({ restoreFocus: false })));
  menu.addEventListener("click", (event) => { if (event.target === menu) close(); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu.classList.contains("mobile-menu--open")) close();
  });
}

/* ---- 13. Team-name check, Google verification, Verify Team, payment ---- */

/* All new UI state lives here. Nothing in it is trusted by the server:
   the backend re-verifies identity, duplicates, fee and payment itself. */
const vs = {
  name: { checked: null, available: null },           // normalized name last checked / found available
  acct: { verifiedEmail: null, registered: null, busy: false },
  team: { fingerprint: null, verified: false, busy: false },
  pay: { busy: false, pending: null, snapshot: null, session: null, done: false, failure: "" },
};

class UserFacingError extends Error {}

const normTeam = (name) => collapse(name).toLowerCase();
const normEmail = (email) => String(email || "").toLowerCase().trim();

function setMsg(node, text, tone) {
  setText(node, text || "");
  const cls = "vmsg" + (tone ? ` vmsg--${tone}` : "");
  if (node.className !== cls) node.className = cls;
}

/* Same key the backend uses: SHA-256 hex of the normalized value. */
async function sha256Hex(text) {
  if (!window.crypto || !window.crypto.subtle) throw new Error("Secure context required");
  const buf = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* Single-document lookups only (no queries, no listing). */
async function reservationExists(collectionName, normalizedValue) {
  const key = await sha256Hex(normalizedValue);
  const snap = await getDoc(doc(db, CONFIG.collectionName, readTournamentId(), collectionName, key));
  return snap.exists();
}
const isTeamNameTaken = (name) => reservationExists("teamNames", normTeam(name));
const isEmailRegistered = (email) => reservationExists("leaderEmails", normEmail(email));

async function fetchFreshTournament() {
  const snap = await getDoc(doc(db, CONFIG.collectionName, readTournamentId()));
  if (!snap.exists()) {
    return { t: null, eligibility: { open: false, title: "Tournament not found", message: "This tournament could not be found." } };
  }
  const t = normalizeTournament(snap.data() || {});
  return { t, eligibility: getEligibility(t) };
}

/* ---- Snapshot of everything Verify Team vouches for ---- */

function registrationSnapshot() {
  const players = [];
  PLAYERS.forEach((n) => {
    if (n === 5 && !playerFilled(5)) return;
    const p = `p${n}`;
    players.push({ number: n, name: val(`${p}-name`), ign: val(`${p}-ign`), uid: val(`${p}-uid`), gender: val(`${p}-gender`) });
  });
  return {
    teamName: val("team-name"),
    leaderEmail: normEmail(val("p1-email")),
    leaderPhone: canonicalPhone(val("p1-phone")),
    players,
    rulesAccepted: state.rulesAccepted,
  };
}
const fingerprint = () => JSON.stringify([registrationSnapshot(), vs.acct.verifiedEmail]);

/* ---- Feature 1: Check Availability ---- */

function resetNameCheck() {
  vs.name = { checked: null, available: null };
  el.checkNameBtn.classList.remove("is-ok");
  el.checkNameBtn.disabled = false;
  setText(el.checkNameBtn, "Check Availability");
  setMsg(el.nameMsg, "");
}

async function onCheckName() {
  if (!state.eligibility || !state.eligibility.open) return;
  const name = val("team-name");
  const problem = validateAll()["team-name"];
  if (problem) {
    showFieldError("team-name", problem);
    byId("team-name").focus();
    return;
  }
  showFieldError("team-name", "");
  const normalized = normTeam(name);
  vs.name = { checked: normalized, available: null };
  el.checkNameBtn.classList.remove("is-ok");
  el.checkNameBtn.disabled = true;
  setText(el.checkNameBtn, "Checking…");
  setMsg(el.nameMsg, "");
  try {
    const taken = await isTeamNameTaken(name);
    if (normTeam(val("team-name")) !== normalized) return; /* edited meanwhile: result is stale */
    el.checkNameBtn.disabled = false;
    if (taken) {
      setText(el.checkNameBtn, "Check Availability");
      setMsg(el.nameMsg, "This team name is already registered in this tournament. Please choose a different name.", "bad");
    } else {
      vs.name.available = normalized;
      el.checkNameBtn.classList.add("is-ok");
      setText(el.checkNameBtn, "Available");
      setMsg(el.nameMsg, "This team name is available.", "ok");
    }
  } catch (err) {
    console.error("Team name check failed", err);
    if (normTeam(val("team-name")) !== normalized) return;
    vs.name = { checked: null, available: null };
    el.checkNameBtn.disabled = false;
    setText(el.checkNameBtn, "Check Availability");
    setMsg(el.nameMsg, "Could not check the team name. Check your connection and try again.", "bad");
  }
}

/* ---- Feature 2: Verify Account (Firebase Google sign-in) ---- */

function renderAccount() {
  const a = vs.acct;
  const ok = !!a.verifiedEmail;
  el.verifyAccountBtn.classList.toggle("is-ok", ok);
  if (el.verifyAccountBtn.disabled !== a.busy) el.verifyAccountBtn.disabled = a.busy;
  setText(el.verifyAccountLabel, a.busy ? "Opening Google…" : ok ? (a.registered ? "Verified" : "Account Verified") : "Verify Account");
  if (ok) setMsg(el.accountMsg, a.registered ? "Email is already registered" : "Email is available to registration", a.registered ? "bad" : "ok");
}

function resetAccount() {
  vs.acct = { verifiedEmail: null, registered: null, busy: vs.acct.busy };
  setMsg(el.accountMsg, "");
  renderAccount();
}

function authErrorMessage(err) {
  switch (err && err.code) {
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "Google sign-in was cancelled. Click Verify Account to try again.";
    case "auth/popup-blocked":
      return "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.";
    case "auth/network-request-failed":
      return "Network problem during Google sign-in. Check your connection and try again.";
    case "auth/unauthorized-domain":
      return "Google sign-in is not enabled for this website address yet. Please contact ES Trainers.";
    case "auth/operation-not-allowed":
      return "Google sign-in is not turned on yet. Please contact ES Trainers.";
    case "auth/user-disabled":
      return "This Google account has been disabled. Please contact ES Trainers.";
    case "auth/too-many-requests":
      return "Too many attempts. Please wait a minute and try again.";
    default:
      return "Google sign-in failed. Please try again.";
  }
}

async function onVerifyAccount() {
  if (vs.acct.busy || !state.eligibility || !state.eligibility.open) return;
  const problem = validateAll()["p1-email"];
  if (problem) {
    showFieldError("p1-email", problem);
    byId("p1-email").focus();
    return;
  }
  showFieldError("p1-email", "");
  const email = normEmail(val("p1-email"));
  vs.acct = { verifiedEmail: null, registered: null, busy: true };
  setMsg(el.accountMsg, "");
  renderAccount();

  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account", login_hint: email });
  try {
    const result = await signInWithPopup(auth, provider);
    const googleEmail = normEmail(result.user && result.user.email);
    if (normEmail(val("p1-email")) !== email) {
      vs.acct.busy = false;
      renderAccount();
      setMsg(el.accountMsg, "The email changed during sign-in. Click Verify Account again.", "bad");
      return;
    }
    if (googleEmail !== email) {
      await signOut(auth).catch(() => {});
      vs.acct.busy = false;
      renderAccount();
      setMsg(el.accountMsg, `You signed in as ${googleEmail || "another account"}, which does not match ${email}. Sign in with the Team Leader Email, or correct the email field.`, "bad");
      return;
    }
    let registered;
    try {
      registered = await isEmailRegistered(email);
    } catch (err) {
      console.error("Email registration check failed", err);
      vs.acct.busy = false;
      renderAccount();
      setMsg(el.accountMsg, "Signed in, but we could not check existing registrations. Please try again.", "bad");
      return;
    }
    if (normEmail(val("p1-email")) !== email) { vs.acct.busy = false; renderAccount(); return; }
    vs.acct = { verifiedEmail: email, registered, busy: false };
    renderAccount();
    invalidateTeamVerification();
  } catch (err) {
    console.error("Google sign-in failed", err);
    vs.acct.busy = false;
    renderAccount();
    setMsg(el.accountMsg, authErrorMessage(err), "bad");
  }
}

/* ---- Invalidation: any relevant change requires a fresh check ---- */

function onRegistrationChanged(event) {
  const id = event.target && event.target.id;
  if (id === "team-name" && vs.name.checked !== null && normTeam(val("team-name")) !== vs.name.checked) resetNameCheck();
  if (id === "p1-email" && normEmail(val("p1-email")) !== vs.acct.verifiedEmail) resetAccount();
  if (vs.team.verified && fingerprint() !== vs.team.fingerprint) invalidateTeamVerification();
}

function invalidateTeamVerification() {
  if (vs.pay.pending || vs.pay.done || vs.pay.busy || !vs.team.verified) return;
  vs.team.verified = false;
  vs.team.fingerprint = null;
  renderTeamButton();
  setHidden(el.payBox, true);
  setMsg(el.payMsg, "");
}

/* ---- Locks and button rendering ---- */

function applyLock() {
  const closed = !state.eligibility || !state.eligibility.open;
  const frozen = vs.pay.busy || !!vs.pay.pending || vs.pay.done;
  const lock = closed || frozen;
  if (el.fields.disabled !== lock) el.fields.disabled = lock;
  [el.reviewBtn, el.openRules].forEach((b) => { if (b.disabled !== lock) b.disabled = lock; });
  const vt = lock || vs.team.busy;
  if (el.verifyTeamBtn.disabled !== vt) el.verifyTeamBtn.disabled = vt;
  const pb = vs.pay.busy || vs.pay.done || !!vs.pay.pending;
  if (el.payBtn.disabled !== pb) el.payBtn.disabled = pb;
  syncPayBtn();
}

function renderTeamButton() {
  el.verifyTeamBtn.classList.toggle("is-ok", vs.team.verified);
  setText(el.verifyTeamBtn, vs.team.busy ? "Verifying…" : vs.team.verified ? "Verified Everything" : "Verify Team");
  applyLock();
}

/* Payment button: visual state only. It never starts, changes or verifies a payment. */
const PAY_BTN_LABELS = {
  idle: "Swipe to pay",
  processing: "Preparing secure payment…",
  verifying: "Verifying payment…",
  success: "Payment confirmed",
};
function payBtnState() {
  if (vs.pay.done) return "success";
  if (vs.pay.pending) return "verifying";
  if (vs.pay.busy) return "processing";
  return "idle";
}
function syncPayBtn() {
  const s = payBtnState();
  if (el.payBtn.dataset.state !== s) el.payBtn.dataset.state = s;
  setText(el.payLabel, PAY_BTN_LABELS[s]);
  const t = state.tournament;
  setText(el.payAmt, t && t.feeInr ? `₹${t.feeInr.toLocaleString("en-IN")}` : "");
  setHidden(el.payAmt, !(t && t.feeInr));
  el.payBtn.setAttribute("aria-label", t && t.feeInr && s === "idle" ? `${PAY_BTN_LABELS.idle}, ₹${t.feeInr.toLocaleString("en-IN")}. Press Enter or Space to pay.` : PAY_BTN_LABELS[s]);
}
/* ---- Swipe-to-pay (input + presentation ONLY) ----
   The swipe never starts a payment by itself. When it completes (or Enter/Space is pressed) it dispatches a click on #pay-btn, which
   runs the existing onPay handler: the same server session + order creation, Razorpay Checkout and server verification. Real pointer
   clicks on the control are swallowed, so a plain tap or click cannot pay; only a completed swipe or the keyboard can.
   onPay's own guards (busy / pending / done) and the `fired` latch below prevent a second initiation. */
function initSwipePay() {
  const root = el.payBtn;
  const thumb = root.querySelector(".swipe__thumb");
  if (!thumb) return;
  const THRESHOLD = 0.85;
  let disabled = false;
  Object.defineProperty(root, "disabled", { configurable: true, get: () => disabled, set: (v) => { disabled = !!v; root.setAttribute("aria-disabled", disabled ? "true" : "false"); } });
  let x = 0, max = 0, startX = 0, startOffset = 0, pointerId = null, dragging = false, fired = false, lastState = "idle", errTimer = 0;
  const measure = () => {
    const pad = parseFloat(getComputedStyle(root).getPropertyValue("--pad")) || 4;
    max = Math.max(0, root.clientWidth - thumb.offsetWidth - pad * 2);
    return max;
  };
  const setX = (v) => {
    x = Math.min(Math.max(v, 0), max);
    root.style.setProperty("--x", `${x}px`);
    root.style.setProperty("--p", max ? (x / max).toFixed(3) : "0");
  };
  const resetThumb = () => { root.classList.remove("is-complete"); measure(); setX(0); };
  const flashError = () => {
    root.dataset.error = "true";
    clearTimeout(errTimer);
    errTimer = setTimeout(() => { delete root.dataset.error; }, 3500);
  };
  const clearError = () => { clearTimeout(errTimer); delete root.dataset.error; };

  /* Hand over to the existing, trusted payment initiation handler. */
  const trigger = () => {
    if (fired || disabled || root.dataset.state !== "idle") return;
    fired = true;
    clearError();
    root.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    if (root.dataset.state === "idle") { /* onPay declined (for example registration closed): nothing started, so go back */
      fired = false;
      resetThumb();
      flashError();
    }
  };
  const complete = () => { measure(); setX(max); root.classList.add("is-complete"); trigger(); };

  /* A real tap/click (pointer) must never pay: swallow it before onPay (registered after this listener) can see it. */
  root.addEventListener("click", (event) => {
    if (event.isTrusted && event.detail > 0) { event.stopImmediatePropagation(); event.preventDefault(); }
  }, true);
  root.addEventListener("contextmenu", (event) => event.preventDefault());

  thumb.addEventListener("pointerdown", (event) => {
    if (disabled || fired || root.dataset.state !== "idle") return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    measure();
    dragging = true;
    pointerId = event.pointerId;
    startX = event.clientX;
    startOffset = x;
    try { thumb.setPointerCapture(pointerId); } catch (e) { /* not fatal */ }
    root.classList.add("is-dragging");
    clearError();
    event.preventDefault();
  });
  thumb.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== pointerId) return;
    setX(startOffset + event.clientX - startX);
  });
  const endDrag = (event, cancelled) => {
    if (!dragging || event.pointerId !== pointerId) return;
    dragging = false;
    root.classList.remove("is-dragging");
    try { thumb.releasePointerCapture(pointerId); } catch (e) { /* ignore */ }
    if (!cancelled && max > 0 && x / max >= THRESHOLD) complete(); else setX(0);
  };
  thumb.addEventListener("pointerup", (event) => endDrag(event, false));
  thumb.addEventListener("pointercancel", (event) => endDrag(event, true));

  /* Keyboard: Enter or Space does the same as a completed swipe. */
  root.addEventListener("keydown", (event) => {
    if (event.target !== root) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault(); /* also stops Space from scrolling the page */
      if (event.key === "Enter" && !event.repeat) complete();
    }
  });
  root.addEventListener("keyup", (event) => {
    if (event.target === root && event.key === " ") { event.preventDefault(); complete(); }
  });

  /* Keep the thumb in step with the existing payment state (applyLock/syncPayBtn drive data-state and visibility). */
  const reconcile = () => {
    const s = root.dataset.state;
    if (s === "idle") {
      if (vs.pay.pending) { lastState = s; return; } /* payment session created, Razorpay window open: stay put while hidden */
      if (!dragging && (fired || x > 0 || root.classList.contains("is-complete"))) {
        const failedStart = lastState === "processing";
        fired = false;
        resetThumb();
        if (failedStart) flashError();
      }
    } else if (!dragging) {
      measure(); setX(max); root.classList.add("is-complete");
    }
    lastState = s;
  };
  new MutationObserver(reconcile).observe(root, { attributes: true, attributeFilter: ["data-state", "hidden"] });
  if (window.ResizeObserver) new ResizeObserver(() => { measure(); setX(root.classList.contains("is-complete") ? max : Math.min(x, max)); }).observe(root);
}

/* Presentation helper for the redesigned form buttons: the existing handlers set text such as "Checking…" or "Verifying…" while a
   button is busy; mirror that as data-loading so CSS can show a spinner. It changes no behaviour. */
function initButtonLoadingStyle() {
  [el.checkNameBtn, el.verifyAccountBtn, el.verifyTeamBtn].forEach((btn) => {
    const sync = () => { const busy = btn.disabled && /…\s*$/.test(btn.textContent || ""); if (btn.hasAttribute("data-loading") !== busy) btn.toggleAttribute("data-loading", busy); };
    new MutationObserver(sync).observe(btn, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    sync();
  });
}

function renderPayButton() {
  syncPayBtn();
}

function showIssues(issues) {
  el.verifyIssuesList.replaceChildren();
  issues.forEach((issue) => {
    const li = document.createElement("li");
    if (issue.focus && byId(issue.focus)) {
      const a = document.createElement("a");
      a.href = `#${issue.focus}`;
      a.textContent = issue.text;
      a.addEventListener("click", (event) => { event.preventDefault(); byId(issue.focus).focus(); });
      li.appendChild(a);
    } else {
      li.textContent = issue.text;
    }
    el.verifyIssuesList.appendChild(li);
  });
  setHidden(el.verifyIssues, issues.length === 0);
  if (issues.length) el.verifyIssues.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/* ---- Feature 3: Verify Team (everything is checked fresh) ---- */

async function onVerifyTeam() {
  if (vs.team.busy || !state.eligibility || !state.eligibility.open) return;
  vs.team.busy = true;
  vs.team.verified = false;
  vs.team.fingerprint = null;
  setHidden(el.payBox, true);
  showIssues([]);
  renderTeamButton();

  const before = fingerprint();
  const issues = [];
  try {
    /* Existing form validation: required fields, formats, duplicate UIDs. */
    const fieldErrors = applyErrors(validateAll());
    Object.keys(fieldErrors).forEach((id) => issues.push({ text: `${fieldLabel(id)}: ${fieldErrors[id]}`, focus: id }));

    /* Tournament still open + slot still free (fresh read, not the cached page state). */
    try {
      const fresh = await fetchFreshTournament();
      if (!fresh.eligibility.open) issues.push({ text: `${fresh.eligibility.title}. ${fresh.eligibility.message}` });
      else if (!fresh.t.rules) issues.push({ text: "The rules for this tournament have not been published yet." });
    } catch (err) {
      console.error("Tournament re-check failed", err);
      issues.push({ text: "Could not check the tournament right now. Check your connection and try again." });
    }

    if (!state.rulesAccepted) issues.push({ text: "Read and accept the Rules & Terms.", focus: "open-rules" });

    /* Team name, checked again against Firestore. */
    if (!fieldErrors["team-name"]) {
      try {
        if (await isTeamNameTaken(val("team-name"))) {
          issues.push({ text: "This team name is already registered in this tournament.", focus: "team-name" });
          vs.name = { checked: normTeam(val("team-name")), available: null };
          el.checkNameBtn.classList.remove("is-ok");
          setText(el.checkNameBtn, "Check Availability");
          setMsg(el.nameMsg, "This team name is already registered in this tournament. Please choose a different name.", "bad");
        }
      } catch (err) {
        console.error("Team name re-check failed", err);
        issues.push({ text: "Could not check the team name. Check your connection and try again." });
      }
    }

    /* Google account: signed in, same as the leader email, and not already registered. */
    if (!fieldErrors["p1-email"]) {
      const email = normEmail(val("p1-email"));
      const user = auth.currentUser;
      const viaGoogle = !!user && user.providerData.some((p) => p.providerId === "google.com");
      if (!vs.acct.verifiedEmail || vs.acct.verifiedEmail !== email) {
        issues.push({ text: "Verify your Google account with the Verify Account button. It must match the Team Leader Email.", focus: "verify-account-btn" });
      } else if (!user || !viaGoogle || normEmail(user.email) !== email) {
        resetAccount();
        issues.push({ text: "Your Google sign-in is no longer active. Click Verify Account again.", focus: "verify-account-btn" });
      } else {
        try {
          await user.getIdToken(true); /* fails if the session was revoked or the account disabled */
          const registered = await isEmailRegistered(email);
          if (vs.acct.verifiedEmail === email) { vs.acct.registered = registered; renderAccount(); }
          if (registered) issues.push({ text: "This email is already registered for this tournament.", focus: "p1-email" });
        } catch (err) {
          console.error("Account re-check failed", err);
          resetAccount();
          issues.push({ text: "Could not re-check your Google account. Click Verify Account again.", focus: "verify-account-btn" });
        }
      }
    }

    /* Leader phone: one phone number = one registration per tournament. Checked by the backend (the server enforces it
       again at order creation and payment confirmation). Fails closed: if it cannot be checked, Verify Team does not pass. */
    if (!fieldErrors["p1-phone"] && !issues.some((i) => i.focus === "verify-account-btn" || i.focus === "p1-email")) {
      try {
        const user = auth.currentUser;
        const idToken = await user.getIdToken();
        const res = await callBackend({ action: "checkPhone", tournamentId: readTournamentId(), idToken, leaderEmail: normEmail(val("p1-email")), leaderPhone: canonicalPhone(val("p1-phone")) });
        if (res && res.ok && res.phoneAvailable === false) issues.push({ text: PHONE_TAKEN_MESSAGE, focus: "p1-phone" });
        else if (!res || !res.ok) issues.push({ text: (res && res.error) || "Could not check the phone number right now. Please try again.", focus: "p1-phone" });
      } catch (err) {
        console.error("Phone check failed", err);
        issues.push({ text: err instanceof UserFacingError ? err.message : "Could not check the phone number. Check your connection and try again.", focus: "p1-phone" });
      }
    }

    if (!issues.length && fingerprint() !== before) issues.push({ text: "The form changed while checking. Click Verify Team again." });

    if (!issues.length) {
      vs.team.verified = true;
      vs.team.fingerprint = before;
      setMsg(el.payMsg, "");
      renderPayButton();
      setHidden(el.payBox, false);
      loadCheckoutScript().catch(() => { /* shown clearly if it is still unavailable when the player swipes */ });
    }
  } catch (err) {
    console.error("Verify Team failed", err);
    issues.push({ text: "Something went wrong while verifying. Please try again." });
  } finally {
    vs.team.busy = false;
    renderTeamButton();
  }
  showIssues(issues);
}

/* ---- Feature 4: Payment (Razorpay STANDARD CHECKOUT, verified by the Apps Script backend) ----
   1. Verify Team + Google verification (unchanged).
   2. Swipe -> the backend re-validates everything, stores this registration on the SERVER, creates ONE Razorpay order for it (the amount is the
      tournament's entry fee, decided by the server) and stores the order id on the session. Only then does this page open Razorpay Checkout.
   3. Checkout reports success to the page, but that is NOT proof: the page sends the payment id, order id and signature to the backend, which
      verifies the signature with the STORED order id, fetches the payment from Razorpay, and registers the team.
   4. If the callback never arrives (tab closed, flaky network, UPI app switch) the server still finds the payment by its ORDER: the page asks
      (verify:true), and a 5-minute server trigger reconciles every unresolved order. The player never has to pay twice.
   5. This page only ASKS the server. Success is shown only when the server answers "confirmed" with verified:true. A callback, a closed
      window or a receipt is never proof of payment. */

const CHECKOUT_SCRIPT = "https://checkout.razorpay.com/v1/checkout.js"; /* Razorpay's official Standard Checkout script. Nothing else is ever loaded. */
const PENDING_ID_RE = /^pp_[0-9a-f]{24}$/;
const ORDER_ID_RE = /^order_[A-Za-z0-9]{8,40}$/;
const PAYMENT_ID_RE = /^pay_[A-Za-z0-9]{6,40}$/;
const KEY_ID_RE = /^rzp_(test|live)_[A-Za-z0-9]+$/;

/* The backend answers with JSON. text/plain keeps this a "simple" request (no CORS preflight). Network and format problems are thrown
   as a UserFacingError that says whether the call is safe to repeat (err.retry). */
async function callBackend(body) {
  if (!/^https:\/\/script\.google\.com\/macros\/s\//.test(PAYMENT_BACKEND_URL)) {
    throw new UserFacingError("Payment is not configured. Please contact ES Trainers on WhatsApp.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(PAYMENT_BACKEND_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch (parseError) {
      /* An HTML page instead of JSON means the web app is not deployed for public access or is mid-update. */
      const e = new UserFacingError("The registration server sent an unexpected reply. Please try again in a minute. If it keeps happening, contact ES Trainers.");
      e.retry = true; e.code = "BAD_REPLY";
      throw e;
    }
  } catch (err) {
    if (err instanceof UserFacingError) throw err;
    const e = new UserFacingError("We could not reach the registration server. Check your connection and try again.");
    e.retry = true; e.code = "NETWORK";
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
/* Never throws: returns { ok:false, retry:true, code } for network/format problems so verification can simply try again. */
async function callBackendSafe(body) {
  try { return await callBackend(body); }
  catch (err) { console.error("Backend call failed:", body && body.action, err && err.code || err); return { ok: false, retry: true, code: (err && err.code) || "NETWORK", error: err && err.message }; }
}

function setPayBusy(busy) {
  vs.pay.busy = busy;
  el.payBtn.setAttribute("aria-busy", busy ? "true" : "false");
  applyLock();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* The id of an unfinished payment session is remembered so a refresh can ask the server what became of it. It is not a secret. */
const PAY_SESSION_KEY = "es_bgmi_open_payment_v2";
const PAY_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; /* the server keeps reconciling for 7 days */
function savePaySession(pendingId) {
  try { localStorage.setItem(PAY_SESSION_KEY, JSON.stringify({ tid: readTournamentId(), pendingId, ts: Date.now() })); } catch (e) { /* storage blocked: the server trigger still completes the registration */ }
}
function readPaySession() {
  try {
    const o = JSON.parse(localStorage.getItem(PAY_SESSION_KEY) || "null");
    if (o && o.tid === readTournamentId() && PENDING_ID_RE.test(String(o.pendingId || "")) && Date.now() - Number(o.ts) < PAY_SESSION_MAX_AGE_MS) return o;
  } catch (e) { /* ignore */ }
  return null;
}
function clearPaySession() {
  try { localStorage.removeItem(PAY_SESSION_KEY); localStorage.removeItem("es_bgmi_open_payment_v1"); } catch (e) { /* ignore */ }
}

function setPbStatus(text, tone) {
  setText(el.pbStatus, text || "");
  el.pbStatus.className = "pbpanel__status" + (tone ? ` is-${tone}` : "");
}

/* ---- Razorpay Checkout script (loaded on demand from Razorpay's own domain) ---- */
let checkoutScriptPromise = null;
function loadCheckoutScript() {
  if (window.Razorpay) return Promise.resolve();
  if (!checkoutScriptPromise) {
    checkoutScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = CHECKOUT_SCRIPT;
      script.async = true;
      const timer = setTimeout(() => reject(new Error("Razorpay Checkout timed out")), 20000);
      script.onload = () => { clearTimeout(timer); window.Razorpay ? resolve() : reject(new Error("Razorpay Checkout did not initialise")); };
      script.onerror = () => { clearTimeout(timer); reject(new Error("Razorpay Checkout failed to load")); };
      document.head.appendChild(script);
    }).catch((err) => {
      checkoutScriptPromise = null; /* allow a later retry */
      document.querySelectorAll(`script[src="${CHECKOUT_SCRIPT}"]`).forEach((n) => n.remove());
      throw err;
    });
  }
  return checkoutScriptPromise;
}

/* ---- Payment panel ---- */

function showPaymentPanel(feeInr) {
  setText(el.pbFee, `₹${feeInr.toLocaleString("en-IN")}`);
  setHidden(el.pbRestart, true);
  setHidden(el.pbReopen, false);
  setHidden(el.pbCheck, false);
  setHidden(el.payBtn, true);
  setMsg(el.payMsg, "");
  setHidden(el.pbPanel, false);
}

function resetPaymentPanel() {
  setHidden(el.pbPanel, true);
  setHidden(el.pbRestart, true);
  setHidden(el.pbReopen, true);
  setHidden(el.pbCheck, true);
  setPbStatus("");
  setHidden(el.payBtn, false);
}

const PAY_WAITING_TEXT = "Complete your payment in the Razorpay window. Your registration is confirmed automatically once Razorpay confirms the payment. Do not pay twice.";

async function onPay() {
  if (vs.pay.busy || vs.pay.done || vs.pay.pending) return; /* one open payment session at a time */
  if (state.raw) renderTournament(state.raw); /* re-evaluate the deadline right now (device clock; backend is authoritative) */
  if (!state.eligibility || !state.eligibility.open) {
    showIssues([{ text: state.eligibility ? state.eligibility.message : "Registration is not available." }]);
    return;
  }
  if (!vs.team.verified || fingerprint() !== vs.team.fingerprint) {
    invalidateTeamVerification();
    showIssues([{ text: "Please verify your team again before paying." }]);
    return;
  }
  const displayFee = state.tournament && state.tournament.feeInr;
  if (!Number.isInteger(displayFee) || displayFee < 1) {
    showIssues([{ text: "The entry fee for this tournament is not set. Please contact ES Trainers. You have not been charged." }]);
    return;
  }
  vs.pay.failure = "";
  setPayBusy(true);
  setMsg(el.payMsg, "Preparing secure payment…", "");

  try {
    const user = auth.currentUser;
    if (!user || normEmail(user.email) !== vs.acct.verifiedEmail) throw new UserFacingError("Your Google sign-in is no longer active. Click Verify Account again.");
    const idToken = await user.getIdToken(true);
    const registration = registrationSnapshot();
    const scriptReady = loadCheckoutScript(); /* loads while the server prepares the order */
    scriptReady.catch(() => { /* handled below */ });
    /* The server validates everything again, stores the registration, and creates the order. Nothing about the price is sent from here. */
    const res = await callBackend({ action: "startPayment", tournamentId: readTournamentId(), idToken, registration });
    if (!res || !res.ok) {
      setPayBusy(false);
      setMsg(el.payMsg, "");
      const notConfigured = res && /^(PAYMENT_NOT_CONFIGURED|PAYMENT_MODE|RAZORPAY_|FEE_CONFIG)/.test(String(res.code || ""));
      if (res && res.retry) { setMsg(el.payMsg, res.error || "Please try again in a moment. You have not been charged.", "bad"); return; }
      if (!notConfigured) invalidateTeamVerification();
      showIssues([{ text: (res && res.error) || "Could not start the payment. Please verify your team again." }]);
      return;
    }
    /* What the server created must agree with what this page shows. A mismatch means stale data: do not open Checkout. */
    if (!PENDING_ID_RE.test(String(res.pendingId || "")) || !ORDER_ID_RE.test(String(res.orderId || "")) || !KEY_ID_RE.test(String(res.keyId || "")) ||
        res.currency !== "INR" || res.amountPaise !== displayFee * 100) {
      setPayBusy(false);
      throw new UserFacingError("The payment amount prepared by the server does not match the entry fee shown. Please refresh the page and try again. You have not been charged.");
    }
    try { await scriptReady; }
    catch (err) {
      setPayBusy(false);
      throw new UserFacingError("Razorpay's payment window could not be loaded. Check your connection and swipe again. You have not been charged.");
    }
    vs.pay.snapshot = registration;
    vs.pay.session = res;
    vs.pay.pending = { pendingId: res.pendingId };
    savePaySession(res.pendingId);
    setPayBusy(false);
    applyLock();
    showPaymentPanel(displayFee);
    startPolling("checkout");
    openCheckout(res);
  } catch (err) {
    console.error("Could not start payment", err);
    setPayBusy(false);
    /* "Not charged" is only true if no payment session was ever opened. Once one exists, say nothing that cannot be known. */
    const sessionOpened = !!vs.pay.pending;
    setMsg(el.payMsg, err instanceof UserFacingError ? err.message : sessionOpened
      ? "Something went wrong after the payment window was prepared. If you paid, do not pay again: your registration is confirmed automatically once Razorpay confirms the payment."
      : "Could not start the payment. Check your connection and try again. You have not been charged.", "bad");
  }
}

/* ---- Razorpay Checkout ---- */

function openCheckout(session) {
  payFlow.successSeen = false;
  payFlow.phase = "checkout";
  setPbStatus(PAY_WAITING_TEXT);
  const options = {
    key: session.keyId,
    amount: session.amountPaise,
    currency: "INR",
    name: "ES Trainers",
    description: session.description || "BGMI tournament entry",
    order_id: session.orderId,
    prefill: session.prefill || {},
    theme: { color: "#1d6b50" },
    handler: onCheckoutSuccess,
    modal: { ondismiss: onCheckoutDismiss, confirm_close: true },
  };
  try {
    const rzp = new window.Razorpay(options);
    rzp.on("payment.failed", onCheckoutFailed);
    payFlow.rzp = rzp;
    rzp.open();
  } catch (err) {
    console.error("Could not open Razorpay Checkout", err);
    setPbStatus("Razorpay's payment window could not be opened. Use “Open the payment window again”. You have not been charged.", "idle");
  }
}

/* Razorpay says the payment succeeded. That is a CLAIM from the browser: the server decides. */
function onCheckoutSuccess(response) {
  payFlow.successSeen = true;
  payFlow.phase = "verifying";
  openVerification("verify");
  setVerifyStage("verify");
  startPolling("verifying"); /* switch from the slow "Checkout is open" cadence to the fast one right now */
  confirmWithServer({
    razorpay_payment_id: String(response && response.razorpay_payment_id || ""),
    razorpay_order_id: String(response && response.razorpay_order_id || ""),
    razorpay_signature: String(response && response.razorpay_signature || ""),
  });
}

/* The Checkout window was closed without a success callback. The payment may still have gone through (for example a UPI app), so ask the server. */
function onCheckoutDismiss() {
  if (payFlow.successSeen || !vs.pay.pending) return;
  payFlow.phase = "verifying";
  openVerification("check");
  startPolling("verifying");
  pollNow();
}

/* Razorpay documents the payment.failed event. The player can retry inside Checkout, so this only records the reason. */
function onCheckoutFailed(event) {
  const err = event && event.error ? event.error : {};
  payFlow.lastFailure = { code: String(err.code || "").slice(0, 60), reason: String(err.description || err.reason || "").slice(0, 160) };
  console.error("Razorpay reported a failed payment attempt:", payFlow.lastFailure.code);
}

/* Reopen Checkout for the SAME order (no new session, no new order). */
async function reopenPaymentWindow() {
  if (!vs.pay.pending) return;
  if (!vs.pay.session) { onCheckStatus(); return; } /* a refreshed page has no checkout data: ask the server instead */
  try { await loadCheckoutScript(); } catch (err) { setPbStatus("Razorpay's payment window could not be loaded. Check your connection and try again.", "idle"); return; }
  hideVerify();
  startPolling("checkout");
  openCheckout(vs.pay.session);
}

/* ---- Asking the server what happened and driving the verification screen ----
   Nothing here decides that a payment happened. It asks the server, shows what the server answers, and moves the screen forward only when
   the server's answer moves forward. While Checkout is open the page asks only occasionally (a safety net if the callback never fires);
   after a success callback or a closed window it asks every 2 seconds (then every 4) for up to 20 minutes. */

const POLL_OPEN_MS = 20000;
const POLL_FAST_MS = 2000;
const POLL_SLOW_MS = 4000;
const POLL_FAST_WINDOW_MS = 60 * 1000;
const POLL_MAX_MS = 20 * 60 * 1000;
const SLOW_NOTICE_MS = 15 * 1000;
const STAGES = ["check", "verify", "register", "confirm", "done"];

const payFlow = { run: 0, phase: "idle", checking: false, confirming: false, finishing: false, failures: 0, verifyStart: 0, successSeen: false, rzp: null, lastFailure: null };

async function queryPaymentStatus(pendingId, verify) {
  const user = auth.currentUser;
  if (!user) return { ok: false, retry: false, code: "NO_USER" };
  try {
    const idToken = await user.getIdToken();
    return await callBackendSafe({ action: "paymentStatus", tournamentId: readTournamentId(), idToken, pendingId, verify: !!verify });
  } catch (err) {
    console.error("Payment status check failed", err);
    return { ok: false, retry: true, code: "NETWORK" };
  }
}

function startPolling(phase) {
  const run = ++payFlow.run;
  payFlow.phase = phase;
  payFlow.failures = 0;
  payFlow.finishing = false;
  pollLoop(run);
}

async function pollLoop(run) {
  const started = Date.now();
  let phaseSince = Date.now();
  let lastPhase = payFlow.phase;
  while (run === payFlow.run && vs.pay.pending && !vs.pay.done && payFlow.phase !== "idle") {
    if (payFlow.phase !== lastPhase) { lastPhase = payFlow.phase; phaseSince = Date.now(); }
    const wait = payFlow.phase === "checkout" ? POLL_OPEN_MS : (Date.now() - phaseSince < POLL_FAST_WINDOW_MS ? POLL_FAST_MS : POLL_SLOW_MS);
    await sleep(wait);
    if (run !== payFlow.run || !vs.pay.pending || vs.pay.done || payFlow.phase === "idle") return;
    const r = await checkOnce();
    if (r === "done") return;
    if (Date.now() - started > POLL_MAX_MS) { onStalled(); return; }
  }
}

/* One server check (verify:true: the server asks Razorpay). Returns "done", "pending", "processing", "error" or "busy". */
async function checkOnce() {
  if (payFlow.checking || payFlow.confirming) return "busy";
  const id = vs.pay.pending && vs.pay.pending.pendingId;
  if (!id || payFlow.finishing) return "done";
  payFlow.checking = true;
  try {
    const res = await queryPaymentStatus(id, true);
    if (!res || !res.ok) {
      payFlow.failures++;
      console.error("Payment status unavailable:", res && res.code);
      if (payFlow.failures >= 3 && vfy.open) {
        showVerify("retry", { message: "We could not reach the server just now. If you have paid, your payment is safe and we keep checking. Please do not pay again.", canReopen: false, canRestart: !!(vs.pay.pending && vs.pay.pending.resumed) });
      }
      return "error";
    }
    payFlow.failures = 0;
    return applyPaymentState(res);
  } finally {
    payFlow.checking = false;
  }
}
const pollNow = () => { checkOnce(); };

/* After a success callback: send the checkout response to the server for verification, retrying temporary problems. The player is never asked to pay again. */
async function confirmWithServer(ids) {
  if (payFlow.confirming) return;
  payFlow.confirming = true;
  try {
    const pendingId = vs.pay.pending && vs.pay.pending.pendingId;
    for (let attempt = 0; attempt < 7 && pendingId && vs.pay.pending && !payFlow.finishing; attempt++) {
      const user = auth.currentUser;
      if (!user) break;
      let idToken;
      try { idToken = await user.getIdToken(); } catch (e) { idToken = ""; }
      const res = await callBackendSafe(Object.assign({ action: "confirmPayment", tournamentId: readTournamentId(), idToken, pendingId }, ids));
      if (res && res.ok) { payFlow.failures = 0; applyPaymentState(res); return; }
      console.error("confirmPayment answer:", res && res.code, res && res.retry ? "(will retry)" : "(final)");
      if (res && res.retry) { await sleep(Math.min(8000, 1000 * Math.pow(2, attempt))); continue; }
      /* A final refusal (for example the signature could not be verified). Do NOT end the session: the server can still find the payment by its order. */
      break;
    }
  } finally {
    payFlow.confirming = false;
  }
  /* Either retries ran out or the server refused the callback: fall back to asking the server to verify by order. */
  if (vs.pay.pending && !payFlow.finishing) {
    if (!vfy.open) openVerification("verify");
    showVerify("retry", { message: "We could not complete the automatic check yet. Your payment is safe: do not pay again. We keep verifying it with Razorpay and will confirm your registration.", canReopen: false, canRestart: !!(vs.pay.pending && vs.pay.pending.resumed) });
    startPolling("verifying");
    pollNow();
  }
}

/* ---- Verification stages (each is lit only when the server's state has reached it) ---- */
function setVerifyStage(active) {
  const idx = STAGES.indexOf(active);
  [...el.vfyStages.querySelectorAll("li")].forEach((li, i) => {
    li.classList.toggle("is-done", active === "done" || i < idx);
    li.classList.toggle("is-active", active !== "done" && i === idx);
  });
}

function openVerification(stage) {
  if (!vfy.open) { showVerify("pending"); payFlow.verifyStart = Date.now(); }
  setVerifyStage(stage || "check");
}

function applyPaymentState(res) {
  if (!res || !res.ok) return "error";
  const inCheckout = payFlow.phase === "checkout";
  if (res.state === "confirmed" && res.verified === true && res.registrationId) { finishWithSuccess(res); return "done"; }
  if (res.state === "review") { onPaymentReview(res); return "done"; }
  if (res.state === "closed") { onPaymentClosed(res); return "done"; }
  if (res.state === "expired" || res.state === "superseded" || res.state === "unknown" || res.state === "abandoned") { onSessionEnded(res); return "done"; }
  if (res.state === "processing") { openVerification("confirm"); setVerifyStage("confirm"); return "processing"; }
  if (res.state === "unpaid") { /* Razorpay reports no payment attempt for this order */
    if (inCheckout) return "pending";
    onNoPayment(); return "done";
  }
  if (res.state === "failed") { /* Razorpay reports only failed attempts for this order */
    if (inCheckout) return "pending";
    onAttemptFailed(res.failure); return "done";
  }
  const resumed = !!(vs.pay.pending && vs.pay.pending.resumed);
  if (res.state === "verifying") { /* a payment exists but Razorpay has not captured it yet */
    if (inCheckout) return "pending";
    if (!vfy.open || vfy.mode !== "pending") { showVerify("pending"); if (!payFlow.verifyStart) payFlow.verifyStart = Date.now(); }
    setVerifyStage("verify");
    if (payFlow.verifyStart && Date.now() - payFlow.verifyStart > SLOW_NOTICE_MS) {
      showVerify("retry", { message: "Your payment is being verified by Razorpay. Please do not pay again. Your registration is confirmed automatically as soon as Razorpay confirms the payment.", canReopen: false, canRestart: resumed });
    }
    return "pending";
  }
  if (res.state === "uncertain") {
    if (vfy.open) showVerify("retry", { message: "We could not confirm your payment status with Razorpay just now. Please do not pay again. We keep checking and will confirm your registration.", canReopen: false, canRestart: resumed });
    return "pending";
  }
  /* state "pending" */
  if (res.stage === "registering" || res.stage === "verifying") {
    if (!vfy.open || vfy.mode !== "pending") { showVerify("pending"); if (!payFlow.verifyStart) payFlow.verifyStart = Date.now(); }
    setVerifyStage(res.stage === "registering" ? "register" : "verify");
    return "pending";
  }
  if (vfy.open && !inCheckout && payFlow.verifyStart && Date.now() - payFlow.verifyStart > SLOW_NOTICE_MS && vfy.mode === "pending") {
    showVerify("retry", { canReopen: !resumed, canRestart: resumed });
  }
  return "pending";
}

/* The success path: shown only after a verified "confirmed" answer. The stages tick through because the server has confirmed all of them. */
async function finishWithSuccess(res) {
  if (payFlow.finishing) return;
  payFlow.finishing = true;
  payFlow.run++;
  payFlow.phase = "idle";
  /* The stored session is kept until the player has SEEN the success facts: a refresh in the middle of the animation just shows it again
     (the server's confirmed answer is idempotent) instead of leaving a registered player on a blank form. */
  if (!vfy.open) showVerify("pending");
  const reduce = prefersReducedMotion();
  for (const st of ["verify", "register", "confirm", "done"]) {
    setVerifyStage(st);
    if (!reduce) await sleep(st === "done" ? 650 : 480);
  }
  vs.pay.pending = null;
  vs.pay.session = null;
  vs.pay.snapshot = null;
  payFlow.rzp = null;
  hideVerify();
  setPbStatus("");
  setHidden(el.pbPanel, true);
  showSuccess(res);
}

function onStalled() {
  if (!vs.pay.pending) return;
  const resumed = !!vs.pay.pending.resumed;
  showVerify("retry", { message: "Your payment verification is still in progress. Please do not pay again. If you paid and your registration is not confirmed soon, contact ES Trainers with the payment ID from your Razorpay receipt.", canReopen: false, canRestart: resumed });
}

/* Razorpay itself reports that this order has no payment attempt: evidence, not a guess. The session stays open so the player can pay. */
function onNoPayment() {
  if (!vs.pay.session) { /* a refreshed page: there is no payment panel to show this on, so end the session and say it on the screen */
    endPaymentSession(); resetPaymentPanel(); invalidateTeamVerification(); applyLock();
    showVerify("info", { title: "No payment was completed", message: "Razorpay shows no completed payment for your last attempt. Fill in the form and verify your team again to register. If you did pay, do not pay again: ES Trainers finds payments by their order and confirms your registration automatically." });
    return;
  }
  payFlow.phase = "idle";
  payFlow.run++;
  hideVerify();
  setPbStatus("Razorpay shows no completed payment for this attempt. You can open the payment window again to pay.", "idle");
  setHidden(el.pbReopen, !vs.pay.session);
  setHidden(el.pbRestart, false);
}

function onAttemptFailed(failure) {
  const why = failure && failure.reason ? ` (${failure.reason})` : "";
  if (!vs.pay.session) {
    endPaymentSession(); resetPaymentPanel(); invalidateTeamVerification(); applyLock();
    showVerify("info", { title: "The payment did not go through", message: `Your last payment attempt did not go through${why}. Nothing was registered. Fill in the form and verify your team again to try again.` });
    return;
  }
  payFlow.phase = "idle";
  payFlow.run++;
  hideVerify();
  setPbStatus(`The payment attempt did not go through${why}. No registration was made. You can open the payment window again to try again.`, "idle");
  setHidden(el.pbReopen, !vs.pay.session);
  setHidden(el.pbRestart, false);
}

/* Manual fallback only. The normal flow never needs it. */
async function onCheckStatus() {
  if (!vs.pay.pending) return;
  openVerification("check");
  startPolling("verifying"); /* (re)starts the loop even if an earlier one ended */
  pollNow();
}

function onVerifyRetry() {
  const id = (vs.pay.pending && vs.pay.pending.pendingId) || (readPaySession() || {}).pendingId;
  if (!id) { hideVerify(); return; }
  if (!vs.pay.pending) vs.pay.pending = { pendingId: id, resumed: true };
  showVerify("pending");
  payFlow.verifyStart = Date.now();
  setVerifyStage("check");
  startPolling("verifying");
  pollNow();
}

function onVerifyReopen() {
  hideVerify();
  reopenPaymentWindow();
}

function onVerifyRestart() { /* only offered for a resumed session that cannot be re-opened */
  endPaymentSession();
  hideVerify();
  invalidateTeamVerification();
  applyLock();
}

function endPaymentSession() {
  payFlow.run++;
  payFlow.phase = "idle";
  payFlow.finishing = false;
  payFlow.confirming = false;
  payFlow.verifyStart = 0;
  payFlow.rzp = null;
  clearPaySession();
  vs.pay.pending = null;
  vs.pay.session = null;
  vs.pay.snapshot = null;
}

/* The payment arrived but could not be registered automatically. It is safe: ES Trainers reviews it. */
function onPaymentReview(res) {
  endPaymentSession();
  resetPaymentPanel();
  applyLock();
  showVerify("info", {
    title: "Your payment is being checked",
    message: "We received your payment, but it needs a quick manual check before your registration can be confirmed. Do not pay again. ES Trainers will confirm your registration after checking it. If you do not hear back, contact ES Trainers on WhatsApp with the payment ID below.",
    paymentId: res.paymentId || "",
  });
}

function onPaymentClosed(res) {
  endPaymentSession();
  resetPaymentPanel();
  invalidateTeamVerification();
  applyLock();
  showVerify("info", {
    title: "Payment reviewed by ES Trainers",
    message: "ES Trainers has already handled this payment manually (for example, refunded it). You can verify your team again and register if the tournament is still open.",
    paymentId: res.paymentId || "",
  });
}

/* Never says "you have not been charged": a session ending says nothing about money unless Razorpay said so. */
function onSessionEnded(res) {
  endPaymentSession();
  resetPaymentPanel();
  invalidateTeamVerification();
  applyLock();
  showVerify("info", {
    title: "Payment session ended",
    message: res.state === "expired"
      ? "This payment session has ended and Razorpay shows no completed payment for it. You can verify your team again to register. If you did complete a payment, do not pay again: ES Trainers will find it by its order and confirm your registration."
      : "This payment session is no longer active. If you completed a payment, do not pay again: ES Trainers will find it by its order and confirm your registration. Otherwise, verify your team again to register.",
  });
}

function restartPaymentSession() {
  endPaymentSession();
  resetPaymentPanel();
  setMsg(el.payMsg, "");
  applyLock(); /* the server re-validates everything; an unfinished order is still reconciled even if a new one is created */
}

/* After a page refresh / reopened tab: if a payment session was open, ask the server what became of it, automatically. */
async function resumePendingPayment() {
  const s = readPaySession();
  if (!s) return;
  try { if (auth.authStateReady) await auth.authStateReady(); } catch (e) { /* ignore */ }
  if (!auth.currentUser) {
    clearPaySession();
    showVerify("info", {
      title: "We could not check your payment",
      message: "You refreshed the page while a payment may have been open, and your Google sign-in has ended, so this page cannot check it. If you paid, do not pay again: ES Trainers finds payments by their order and confirms your registration automatically, usually within minutes.",
    });
    return;
  }
  vs.pay.pending = { pendingId: s.pendingId, resumed: true };
  applyLock();
  openVerification("check");
  startPolling("verifying");
  pollNow();
}

/* ---- Payment verification screen ----
   Full-screen, shown while the server is confirming the registration. It is only ever told what the SERVER answered.
   The page behind it is made inert, EXCEPT Razorpay's own payment window, which must stay usable (e.g. its "Done" button). */

const vfy = { open: false, mode: "", inerted: [], lastFocus: null };

function inertTargets(skip) {
  return [...document.body.children].filter((n) => n !== skip && !n.hasAttribute("inert") && n.tagName !== "SCRIPT" &&
    !(n.classList && n.classList.contains("razorpay-container")) && !(n.tagName === "IFRAME" && /razorpay/i.test(n.className || "")));
}

function showVerify(mode, { message, paymentId, title, canReopen = false, canRestart = false } = {}) {
  const texts = {
    pending: ["Verifying your payment…", "Please wait while we confirm your team registration."],
    retry: ["Verification is still in progress", message || "Your payment verification is still in progress. Please do not pay again. If you closed the payment window without paying, you can open it again."],
    final: ["Registration could not be completed", message || "The server could not complete this registration."],
    info: ["No payment was received", message || "No payment was found for your last attempt."]
  };
  vfy.mode = mode;
  el.vfyCard.setAttribute("data-mode", mode);
  setText(el.vfyTitle, title || texts[mode][0]);
  setText(el.vfyMsg, texts[mode][1]);
  setText(el.vfyPay, paymentId || "");
  setHidden(el.vfyId, !paymentId);
  setHidden(el.vfyStages, !(mode === "pending" || mode === "retry"));
  setHidden(el.vfyActions, mode === "pending");
  setHidden(el.vfyRetry, mode !== "retry");
  setHidden(el.vfyReopen, !(mode === "retry" && canReopen));
  setHidden(el.vfyRestart, !(mode === "retry" && canRestart));
  setText(el.vfyClose, mode === "retry" ? "Close this message (we keep checking)" : "Back to the form");
  if (!vfy.open) {
    vfy.open = true;
    vfy.lastFocus = document.activeElement;
    vfy.inerted = inertTargets(el.vfy);
    vfy.inerted.forEach((n) => n.setAttribute("inert", ""));
    document.body.classList.add("no-scroll");
    setHidden(el.vfy, false);
  }
  if (document.activeElement !== el.vfyTitle) el.vfyTitle.focus({ preventScroll: true });
}

function hideVerify() {
  if (!vfy.open) return;
  vfy.open = false;
  vfy.mode = "";
  payFlow.verifyStart = 0; /* the "still in progress" timer restarts the next time the screen opens */
  setHidden(el.vfy, true);
  vfy.inerted.forEach((n) => n.removeAttribute("inert"));
  vfy.inerted = [];
  document.body.classList.remove("no-scroll");
}

function showSuccess(res) {
  vs.pay.done = true;
  vs.pay.pending = null;
  setPayBusy(false);
  setHidden(el.formActions, true);
  setHidden(el.errorSummary, true);
  applyLock();

  /* Only a backend-confirmed registration gets the celebration. */
  if (res.status === "confirmed" && res.registrationId) {
    openCelebration(res);
    return;
  }

  /* Anything else (e.g. an older record that is still awaiting review) is reported exactly as stored. */
  const status = String(res.status || "").replace(/_/g, " ") || "received";
  setText(el.successTitle, "Payment verified. Registration received");
  setText(el.successId, res.registrationId || "");
  setText(el.successStatus, status);
  setText(el.successPayment, res.paymentId || "");
  setText(el.successNote, "Please save your Registration ID. Its status is shown above exactly as stored.");
  setHidden(el.successBox, false);
  el.successBox.scrollIntoView({ block: "start", behavior: "smooth" });
  el.successBox.focus({ preventScroll: true });
}

/* ---- Celebration overlay ---- */

const cele = { open: false, timer: null, stopFx: null, inerted: [], lastFocus: null, regId: null };
const prefersReducedMotion = () => !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

function openCelebration(res) {
  cele.open = true;
  cele.regId = res.registrationId || null;
  cele.lastFocus = document.activeElement;
  /* Every value below comes from the backend response (textContent only). */
  const amount = res.amountPaise > 0 ? `₹${(res.amountPaise / 100).toLocaleString("en-IN")}` : "";
  setText(el.celeTeam, res.teamName || "");
  setText(el.celeFTournament, res.tournamentTitle || "");
  setText(el.celeFTeam, res.teamName || "");
  setText(el.celeFReg, res.registrationId || "");
  setText(el.celeFAmount, amount);
  setText(el.celeFPay, res.paymentId || "");
  /* Long values wrap on screen; the full value is also in the title so it is never lost. */
  [[el.celeFTournament, res.tournamentTitle], [el.celeFTeam, res.teamName], [el.celeFReg, res.registrationId], [el.celeFPay, res.paymentId]].forEach(([n, v]) => { if (v) n.setAttribute("title", v); else n.removeAttribute("title"); });
  setHidden(el.celeFTournament.parentElement, !res.tournamentTitle);
  setHidden(el.celeFAmountRow, !amount);
  setHidden(el.celeFPayRow, !res.paymentId);

  /* Everything behind the overlay is inert while it is open. */
  cele.inerted = inertTargets(el.cele);
  cele.inerted.forEach((n) => n.setAttribute("inert", ""));
  document.body.classList.add("no-scroll");

  setHidden(el.celeIntro, false);
  el.celeIntro.classList.remove("is-leaving");
  setHidden(el.celeFinal, true);
  setHidden(el.cele, false);

  if (prefersReducedMotion()) { showCelebrationFinal(); return; }
  el.celeSkip.focus({ preventScroll: true });
  cele.stopFx = startConfetti();
  cele.timer = setTimeout(showCelebrationFinal, 5200);
}

/* Stage 2: stable and readable. It stays until the person clicks Continue (no timeout). */
function showCelebrationFinal() {
  if (!cele.open || !el.celeFinal.hidden) return;
  clearTimeout(cele.timer);
  cele.timer = null;
  const reveal = () => {
    if (cele.stopFx) { cele.stopFx(); cele.stopFx = null; } /* the stable screen has no moving effects */
    setHidden(el.celeIntro, true);
    clearPaySession(); /* the player has now seen the confirmation */
    setHidden(el.celeFinal, false);
    el.celeTitle.focus({ preventScroll: true });
  };
  if (prefersReducedMotion()) { reveal(); return; }
  el.celeIntro.classList.add("is-leaving");
  setTimeout(reveal, 360);
}

function trapCelebrationFocus(event) {
  if (event.key !== "Tab") return;
  const items = [el.celeSkip, el.celeContinue].filter((b) => b.offsetParent !== null);
  if (!items.length) { event.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === el.celeTitle)) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

/* Lightweight canvas confetti (no library). Stops by itself; returns a stop function. */
function startConfetti() {
  const canvas = el.celeFx;
  const ctx = canvas && canvas.getContext && canvas.getContext("2d");
  if (!ctx) return null;
  const colors = ["#1652f0", "#5a8dff", "#09267a", "#7fb2ff", "#ffffff", "#0b1a4a"];
  let w = 0, h = 0, raf = 0, stopped = false;
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth; h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener("resize", resize);
  const parts = [];
  const spawn = (n) => {
    for (let i = 0; i < n; i++) {
      parts.push({
        x: Math.random() * w, y: -12 - Math.random() * h * 0.25,
        vx: (Math.random() - 0.5) * 2.4, vy: 2.2 + Math.random() * 3.4,
        s: 5 + Math.random() * 7, r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.28,
        c: colors[(Math.random() * colors.length) | 0], diamond: Math.random() < 0.4,
      });
    }
  };
  const spawnUntil = performance.now() + 2200;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    window.removeEventListener("resize", resize);
    ctx.clearRect(0, 0, w, h);
  };
  const tick = (now) => {
    if (stopped) return;
    if (now < spawnUntil && parts.length < 140) spawn(3);
    ctx.clearRect(0, 0, w, h);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.x += p.vx + Math.sin(p.y / 38) * 0.5; p.y += p.vy; p.r += p.vr;
      if (p.y > h + 24) { parts.splice(i, 1); continue; }
      ctx.save();
      ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.fillStyle = p.c;
      if (p.diamond) { ctx.beginPath(); ctx.moveTo(0, -p.s); ctx.lineTo(p.s * 0.6, 0); ctx.lineTo(0, p.s); ctx.lineTo(-p.s * 0.6, 0); ctx.closePath(); ctx.fill(); }
      else ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2);
      ctx.restore();
    }
    if (now >= spawnUntil && parts.length === 0) { stop(); return; }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  return stop;
}

function onCelebrationContinue() {
  clearPaySession();
  if (!cele.open) return;
  cele.open = false; /* a double click cannot run this twice */
  clearTimeout(cele.timer);
  cele.timer = null;
  if (cele.stopFx) { cele.stopFx(); cele.stopFx = null; }

  setHidden(el.cele, true);
  cele.inerted.forEach((n) => n.removeAttribute("inert"));
  cele.inerted = [];
  document.body.classList.remove("no-scroll");
  /* The old registration ID / payment ID must never look like they belong to the next registration. */
  [el.celeTeam, el.celeFTournament, el.celeFTeam, el.celeFReg, el.celeFAmount, el.celeFPay].forEach((n) => setText(n, ""));
  cele.regId = null;
  /* The registration is finished. "Back to BGMI tournaments" leaves this page, so no old form data can be mistaken for a new registration. */
  window.location.assign("bgmi.html#tournaments");
}

/* Frontend ONLY. It does not call the backend, Firestore or Razorpay, so it cannot undo the saved
   registration, the verified payment or the email status, and it can never cause another charge.
   A new registration still has to pass every normal check (unique team name, Google-verified leader,
   open tournament, free slot, payment), all of which run again on the server. */
function resetRegistrationForm() {
  vs.name = { checked: null, available: null };
  vs.acct = { verifiedEmail: null, registered: null, busy: false };
  vs.team = { fingerprint: null, verified: false, busy: false };
  vs.pay = { busy: false, pending: null, snapshot: null, session: null, done: false, failure: "" };
  attempted = false;
  state.rulesAccepted = false;

  el.form.reset();
  if (el.rulesDialog.open) el.rulesDialog.close();
  if (el.reviewDialog.open) el.reviewDialog.close();
  el.reviewContent.replaceChildren();

  applyErrors({});
  showSummary({});
  showIssues([]);
  resetNameCheck();
  resetAccount();
  updateRulesStatus();

  setHidden(el.successBox, true);
  setText(el.successId, "");
  setText(el.successPayment, "");
  setText(el.successStatus, "");
  setText(el.successNote, "");
  resetPaymentPanel();
  setHidden(el.payBox, true);
  setMsg(el.payMsg, "");
  el.payBtn.setAttribute("aria-busy", "false");
  setHidden(el.formActions, false);

  renderTeamButton();
  renderPayButton();
  applyLock();

  /* The signed-in Google session belonged to the previous team's leader. */
  signOut(auth).catch(() => {});
}

/* Warn before leaving while a payment is open or waiting to be confirmed. */
window.addEventListener("beforeunload", (event) => {
  if (vs.pay.busy || vs.pay.pending) { event.preventDefault(); event.returnValue = ""; }
});

/* ---- 12. Start ---- */

function start() {
  initNavbar();
  initMobileMenu();
  initDialogs();
  initForm();

  const id = readTournamentId();
  if (!id) {
    showBlockingState({
      title: "No tournament selected",
      text: "This page needs a tournament link such as register-bgmi.html?id=<tournament id>. Please open registration from the BGMI tournaments page.",
    });
    return;
  }

  /* One realtime listener. */
  onSnapshot(
    doc(db, CONFIG.collectionName, id),
    (snap) => {
      if (!snap.exists()) {
        state.tournament = null;
        state.eligibility = null;
        showBlockingState({
          title: "Tournament not found",
          text: "We could not find this tournament. The link may be wrong or the tournament may have been removed.",
        });
        return;
      }
      renderTournament(snap.data() || {});
    },
    () => {
      showBlockingState({
        title: "Could not load the tournament",
        text: "Something went wrong while loading tournament details. Check your internet connection and try again.",
        error: true,
        action: { label: "Try again", href: window.location.href },
      });
    }
  );
}

start();
resumePendingPayment();

/* Re-evaluate at the deadline / start boundary without any Firestore change.
   Only re-renders when the open/closed answer flips and no payment is in flight. */
setInterval(() => {
  if (!state.raw) return;
  renderSummaryCard(); // countdown / closed state of the summary card (patches only changed text)
  if (vs.pay.busy || vs.pay.pending || vs.pay.done) return;
  const open = getEligibility(normalizeTournament(state.raw)).open;
  if (state.eligibility && state.eligibility.open !== open) renderTournament(state.raw);
}, 1000);
