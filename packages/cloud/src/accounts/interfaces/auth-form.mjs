import { escapeHtml } from "../../shared/html.mjs";

export const authFormStyles = `
:root {
  color-scheme: light;
  --ink: #10252a;
  --muted: #53666b;
  --accent: #005c46;
  --focus: #008364;
  --error: #ae2435;
  --radius: 13px;
  --field: #f5f6f6;
  --scenery: min(48svh, 39vw);
  --ease: 150ms ease-out;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  min-height: 100svh;
  position: relative;
  isolation: isolate;
  display: grid;
  place-items: center;
  padding: max(28px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right),env(safe-area-inset-left)) max(18svh,env(safe-area-inset-bottom));
  color: var(--ink);
  background: #fff;
  font: 1rem/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  -webkit-text-size-adjust: 100%;
}
body::before {
  content: "";
  position: absolute;
  z-index: -1;
  inset: auto 0 0;
  height: clamp(0px, 100svh - 27rem, var(--scenery));
  background: url("/account/ink-hills.webp") center bottom / 100% 100% no-repeat;
  mask-image: linear-gradient(transparent, #000 38%);
  pointer-events: none;
}
main { width: min(100%, 380px); min-width: 0; text-align: center; container-type: inline-size; }
.brand { display: flex; gap: 10px; align-items: center; justify-content: center; font-size: 1.375rem; font-weight: 700; letter-spacing: -.04em; }
.mark { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 11px; background: linear-gradient(135deg, #80edcb, #57dcb1); }
.mark::before { content: ""; width: 14px; height: 14px; background: #052b2a; border-radius: 50%; }
h1 { margin: 32px 0; font-size: 2rem; line-height: 1.3; letter-spacing: .015em; }
.intro { margin: -16px 0 24px; font-size: .9375rem; color: var(--muted); overflow-wrap: anywhere; }
form { display: grid; }
.field + .field { margin-top: 16px; }
.field { position: relative; display: flex; align-items: center; text-align: left; min-width: 0; color: var(--muted); }
input {
  width: 100%; min-width: 0; min-height: 54px; padding: 1.25rem 16px .3125rem 48px;
  border: 1px solid transparent; border-radius: var(--radius);
  background: var(--field); color: var(--ink); caret-color: var(--accent);
  font: inherit; scroll-margin: 20px;
  transition: border-color var(--ease), box-shadow var(--ease), background var(--ease);
}
input[autocomplete$="password"] { padding-right: 50px; }
input:hover { border-color: #c9d6d2; }
input:focus {
  outline: 2px solid var(--focus); outline-offset: -2px; border-color: var(--focus);
  box-shadow: 0 0 0 4px rgb(21 186 133 / 13%), 0 0 12px rgb(21 186 133 / 12%);
  background: #fff;
}
input:user-invalid { border-color: var(--error); }
label {
  position: absolute; left: 48px; top: 50%; transform: translateY(-50%); transform-origin: left center;
  color: var(--muted); pointer-events: none; transition: transform var(--ease), color var(--ease);
}
[data-auth-form="login"] input { padding-block: .75rem; }
/* Password managers can preview credentials before :placeholder-shown changes. */
[data-auth-form="login"] label { width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
[data-auth-form="login"] input::placeholder { color: var(--muted); opacity: 1; }
[data-auth-form="login"] input:is(:focus, :autofill, :-webkit-autofill)::placeholder { opacity: 0; }
form:not([data-auth-form="login"]) input:is(:focus, :not(:placeholder-shown)) + label { transform: translateY(-96%) scale(.75); }
input:focus + label, .field:focus-within > svg { color: var(--focus); }
svg { display: block; width: 21px; height: 21px; }
.field > svg { position: absolute; left: 16px; pointer-events: none; }
button, a { touch-action: manipulation; cursor: pointer; }
button { border: 0; font: inherit; transition: background var(--ease), color var(--ease); }
button:focus-visible, a:focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.reveal {
  position: absolute; right: 4px; display: grid; place-items: center; width: 46px; height: 46px;
  border-radius: 10px; background: transparent; color: var(--muted);
}
.reveal:focus-visible { outline-offset: -4px; }
.reveal:hover, .reveal:active { color: var(--accent); background: #e2efeb; }
.reveal[aria-pressed="false"] .hide, .reveal[aria-pressed="true"] .show { display: none; }
button[type="submit"] {
  min-height: 54px; padding: 12px; border-radius: var(--radius);
  background: var(--accent); color: #fff; font-weight: 650; font-size: 1.125rem;
}
button[type="submit"]:hover { background: #004c3a; }
button[type="submit"]:active { background: #003c2d; }
button[type="submit"]:disabled { background: #417767; cursor: wait; }
.message { display: grid; align-items: center; min-height: 26px; margin: 0; color: var(--error); font-size: .875rem; text-align: left; overflow-wrap: anywhere; }
nav { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 0 18px; margin-top: 12px; font-size: .9375rem; }
nav a { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 4px; color: var(--accent); text-decoration: none; font-weight: 600; border-radius: 4px; }
nav a:hover, nav a:active { text-decoration: underline; text-underline-offset: 4px; }
nav span { height: 13px; width: 1px; background: #91a9a1; }
@container (max-width: 13rem) {
  nav { flex-direction: column; gap: 8px; }
  nav span { display: none; }
}
@media (max-width: 720px) {
  body::before { --scenery: min(44svh, 90vw); background-image: url("/account/ink-hills-mobile.webp"); }
  main { max-width: 86vw; }
  h1 { margin: 30px 0; font-size: 1.8125rem; }
}
@media (max-height: 740px) {
  body { padding-bottom: max(14svh,env(safe-area-inset-bottom)); }
  body::before { --scenery: min(31svh, 35vw); }
  h1 { margin: 22px 0; }
  .intro { margin: -8px 0 16px; }
  .field + .field { margin-top: 12px; }
  .message { min-height: 22px; }
}
@media (max-height: 580px) {
  body { padding-block: max(20px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-bottom)); }
  body::before { display: none; }
  h1 { margin: 14px 0; font-size: 1.5rem; }
  .brand { font-size: 1.125rem; }
  .mark { width: 30px; height: 30px; border-radius: 9px; }
  nav { margin-top: 6px; }
}
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
@media (forced-colors: active) {
  input { border-color: CanvasText; }
  input:focus, button:focus-visible, a:focus-visible { outline-color: Highlight; }
}
`;

const paths = {
  username: '<circle cx="12" cy="7" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/>',
  password: '<rect x="4" y="10" width="16" height="12" rx="2.5"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 15v2"/>',
  invite: '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m3 6 9 7 9-7"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18M9.6 5.3 12 5c6.5 0 10 7 10 7s-1 2-3.2 4M6 6.9C3.4 8.9 2 12 2 12s3.5 7 10 7q2.8 0 5.1-1.3M10 10a3 3 0 0 0 4 4"/>',
};

function icon(name, className = "") {
  return `<svg class="${className}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
}

export const authBrand = '<div class="brand"><span class="mark" aria-hidden="true"></span>AgentRoam</div>';

export function authField(name, label, autocomplete, { value = "", login = false } = {}) {
  const password = autocomplete.endsWith("-password");
  const attrs = {
    username: 'minlength="3" maxlength="64"',
    currentPassword: 'type="password"',
  }[name] ?? (password ? 'type="password" minlength="10"' : "");
  return `<div class="field">
    ${icon(password ? "password" : name)}
    <input id="${name}" name="${name}" ${attrs} autocomplete="${autocomplete}" autocapitalize="none" spellcheck="false"
      placeholder="${login ? escapeHtml(label) : " "}" ${value ? `value="${escapeHtml(value)}"` : ""} required>
    <label for="${name}">${label}</label>
    ${password ? `<button class="reveal" type="button" aria-controls="${name}" aria-label="显示${label}" aria-pressed="false">${icon("eye", "show")}${icon("eyeOff", "hide")}</button>` : ""}
  </div>`;
}

export const passwordVisibility = `
function concealPasswords() {
  for (const toggle of document.querySelectorAll('.reveal[aria-pressed="true"]')) {
    document.getElementById(toggle.getAttribute("aria-controls")).type = "password";
    toggle.setAttribute("aria-pressed", "false");
  }
}
window.addEventListener("pagehide", concealPasswords);
for (const toggle of document.querySelectorAll(".reveal")) {
  const input = document.getElementById(toggle.getAttribute("aria-controls"));
  toggle.addEventListener("pointerdown", event => {
    if (document.activeElement === input) event.preventDefault();
  });
  toggle.addEventListener("click", () => {
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    toggle.setAttribute("aria-pressed", String(visible));
  });
}
`;
